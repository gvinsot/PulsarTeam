import express from 'express';
import { errorMessage } from '../lib/errors.js';
import path from 'path';
import fs from 'fs/promises';
import { z } from 'zod';
import { requireRole } from '../middleware/auth.js';
import type { CodeIndexService } from '../services/codeIndexService.js';
import { asyncHandler } from '../lib/asyncHandler.js';

const booleanQuerySchema = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
  if (typeof value === 'boolean') return value;
  const normalized = value.toLowerCase().trim();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'Expected "true" or "false"',
  });
  return z.NEVER;
});

const indexFolderSchema = z.object({
  path: z.string().min(1).max(5000),
  repoName: z.string().min(1).max(200).optional(),
  maxFiles: z.number().int().min(1).max(20000).optional(),
  maxFileSize: z
    .number()
    .int()
    .min(1024)
    .max(5 * 1024 * 1024)
    .optional(),
});

const repoParamsSchema = z.object({
  repoId: z.string().min(1).max(200),
});

const fileOutlineQuerySchema = z.object({
  filePath: z.string().min(1).max(5000),
});

const getSymbolQuerySchema = z.object({
  symbolId: z.string().min(1).max(5000),
  verify: booleanQuerySchema.optional(),
  contextLines: z.coerce.number().int().min(0).max(50).optional(),
});

const searchQuerySchema = z.object({
  query: z.string().min(1).max(1000),
  topK: z.coerce.number().int().min(1).max(50).optional(),
});

const searchSymbolsQuerySchema = searchQuerySchema.extend({
  kind: z.enum(['function', 'class', 'method']).optional(),
});

const referencesQuerySchema = z.object({
  symbolId: z.string().min(1).max(5000),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  minConfidence: z.enum(['high', 'medium', 'low']).optional(),
  includeImports: booleanQuerySchema.optional(),
});

function handleValidationError(res: express.Response, error: unknown) {
  if (error instanceof z.ZodError) {
    return res.status(400).json({ error: 'Validation failed', details: error.issues });
  }
  return null;
}

export function codeIndexRoutes(codeIndexService: CodeIndexService) {
  const router = express.Router();

  // Agent project mirrors (services/codeIndexMirror.ts) hold the code of one
  // project, readable only by that project's agents through the MCP. These
  // tenant-agnostic readers must not serve them to anyone but an admin.
  const hidesPrivate = (req: express.Request) => req.user?.role !== 'admin';
  router.param('repoId', (req, res, next, repoId: string) => {
    if (!hidesPrivate(req)) return next();
    codeIndexService
      .loadIndex(repoId)
      .then(repoIndex => {
        if (codeIndexService.isPrivatePath(repoIndex.repo.rootPath)) {
          res.status(404).json({ error: `Repo "${repoId}" not found` });
          return;
        }
        next();
      })
      // Unknown ids keep their existing per-route error.
      .catch(() => next());
  });

  // Index an arbitrary server-side path. Admin only: the body is a free-form
  // absolute path on the API container's filesystem — unlike /index-project,
  // which is confined to REPOS_BASE_DIR — so any authenticated user of any
  // tenant could otherwise ingest whatever the container can read and then
  // search it back out through the /repos/:repoId/* readers.
  // Agents do NOT come through here: their index_folder tool goes to the
  // separate MCP handler mounted at /api/code-index/mcp (services/codeIndexMcp.ts).
  router.post(
    '/index-folder',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      try {
        const parsed = indexFolderSchema.parse(req.body);
        const result = await codeIndexService.indexFolder({
          folderPath: parsed.path,
          repoName: parsed.repoName,
          maxFiles: parsed.maxFiles,
          maxFileSize: parsed.maxFileSize,
        });
        res.status(201).json(result);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos',
    asyncHandler(async (req, res) => {
      try {
        const repos = await codeIndexService.listRepos();
        res.json(
          hidesPrivate(req)
            ? repos.filter(repo => !codeIndexService.isPrivatePath(repo.rootPath))
            : repos
        );
      } catch (error) {
        res.status(500).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const repo = await codeIndexService.getRepoSummary(params.repoId);
        res.json(repo);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/file-tree',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const tree = await codeIndexService.getFileTree(params.repoId);
        res.json(tree);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/file-outline',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const query = fileOutlineQuerySchema.parse(req.query);
        const outline = await codeIndexService.getFileOutline(params.repoId, query.filePath);
        res.json(outline);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/symbol',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const query = getSymbolQuerySchema.parse(req.query);
        const symbol = await codeIndexService.getSymbol(params.repoId, query.symbolId, {
          verify: query.verify,
          contextLines: query.contextLines,
        });
        res.json(symbol);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/references',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const { symbolId, ...options } = referencesQuerySchema.parse(req.query);
        res.json(await codeIndexService.findReferences(params.repoId, symbolId, options));
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/callers',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const { symbolId, limit, minConfidence } = referencesQuerySchema.parse(req.query);
        res.json(
          await codeIndexService.findCallers(params.repoId, symbolId, { limit, minConfidence })
        );
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(404).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/search-symbols',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const query = searchSymbolsQuerySchema.parse(req.query);
        const results = await codeIndexService.searchSymbols(params.repoId, query);
        res.json(results);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/search-semantic',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const query = searchQuerySchema.parse(req.query);
        const results = await codeIndexService.searchSemantic(params.repoId, query);
        res.json(results);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  router.get(
    '/repos/:repoId/search-text',
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const query = searchQuerySchema.parse(req.query);
        const results = await codeIndexService.searchText(params.repoId, query);
        res.json(results);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  // Auto-index a project by name — looks up REPOS_BASE_DIR/projectName locally
  router.post(
    '/index-project',
    asyncHandler(async (req, res) => {
      const { projectName } = req.body || {};
      if (!projectName) {
        res.status(400).json({ error: 'projectName required' });
        return;
      }

      // Strict validation: only safe alphanumeric names, no path separators or traversal
      if (!/^[a-zA-Z0-9._-]{1,100}$/.test(projectName)) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }

      const reposBaseDir = process.env.REPOS_BASE_DIR;
      if (!reposBaseDir) {
        res.status(400).json({ error: 'REPOS_BASE_DIR not configured on server' });
        return;
      }

      const resolvedBase = path.resolve(reposBaseDir);
      const folderPath = path.resolve(resolvedBase, projectName);

      // Guard against path traversal — ensure resolved path stays within REPOS_BASE_DIR
      if (!folderPath.startsWith(resolvedBase + path.sep) && folderPath !== resolvedBase) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }

      try {
        await fs.access(folderPath);
      } catch {
        res.status(404).json({ error: 'Project folder not found' });
        return;
      }

      // Fire and forget — respond immediately, indexing runs in background
      res.json({ status: 'indexing', projectName });
      codeIndexService
        .indexFolder({ folderPath, repoName: projectName })
        .then(repo =>
          console.log(`[Code Index] Auto-indexed "${projectName}": ${repo.filesIndexed} files`)
        )
        .catch(err =>
          console.error(`[Code Index] Auto-index failed for "${projectName}":`, err.message)
        );
    })
  );

  // Update specific files in an indexed repo (incremental re-index).
  // Admin only: this WRITES caller-supplied content into a shared repo index
  // that every other tenant reads back through the search/outline routes.
  router.post(
    '/repos/:repoId/update-files',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const { files } = req.body || {};
        if (!Array.isArray(files) || files.length === 0) {
          res.status(400).json({
            error: 'files array required (each entry: { path: string, content?: string })',
          });
          return;
        }
        if (files.length > 100) {
          res.status(400).json({ error: 'Maximum 100 files per update' });
          return;
        }
        const fileEntries = files
          .map(f => ({
            path: String(f.path || ''),
            ...(f.content !== undefined ? { content: String(f.content) } : {}),
          }))
          .filter(f => f.path);

        const result = await codeIndexService.updateFiles(params.repoId, fileEntries);
        res.json(result);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  // Destroy an indexed repo. Admin only: repo ids are enumerable through
  // GET /repos, so this was a one-request wipe of anyone else's index.
  router.delete(
    '/repos/:repoId',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      try {
        const params = repoParamsSchema.parse(req.params);
        const result = await codeIndexService.invalidate(params.repoId);
        res.json(result);
      } catch (error) {
        if (handleValidationError(res, error)) return;
        res.status(400).json({ error: errorMessage(error) });
      }
    })
  );

  return router;
}
