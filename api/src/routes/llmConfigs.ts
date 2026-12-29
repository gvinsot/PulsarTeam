import express from 'express';
import { llmConfigBodySchema } from '../schemas/llmConfigs.js';
import { validateBody } from '../lib/validate.js';
import { v4 as uuidv4 } from 'uuid';
import { asyncHandler } from '../lib/asyncHandler.js';
import { decisionConfigSchema } from '../schemas/decision.js';
import { formatZodError } from '../lib/validate.js';
import {
  getAllLlmConfigs,
  getLlmConfig,
  saveLlmConfig,
  deleteLlmConfig,
} from '../services/database.js';
import { requireRole } from '../middleware/auth.js';
import type { AgentManager } from '../services/agentManager/index.js';

function maskApiKey<T extends { apiKey?: string | null }>(config: T, isAdmin: boolean) {
  return { ...config, apiKey: isAdmin ? config.apiKey : config.apiKey ? '********' : '' };
}

export function llmConfigRoutes(agentManager: AgentManager) {
  const router = express.Router();

  // List all LLM configs (any authenticated user)
  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const configs = await getAllLlmConfigs();
      const isAdmin = req.user?.role === 'admin';
      res.json(configs.map(c => maskApiKey(c, isAdmin)));
    })
  );

  // Get single LLM config
  router.get(
    '/:id',
    asyncHandler(async (req, res) => {
      const config = await getLlmConfig(req.params.id);
      if (!config) return res.status(404).json({ error: 'Not found' });
      const isAdmin = req.user?.role === 'admin';
      res.json(maskApiKey(config, isAdmin));
    })
  );

  // Create LLM config — admin only
  router.post(
    '/',
    requireRole('admin'),
    validateBody(llmConfigBodySchema),
    asyncHandler(async (req, res) => {
      const config = {
        id: uuidv4(),
        name: req.body.name || 'Unnamed',
        provider: req.body.provider || '',
        model: req.body.model || '',
        apiKey: req.body.apiKey || '',
        endpoint: req.body.endpoint || '',
        isReasoning: req.body.isReasoning || false,
        managesContext: !!req.body.managesContext,
        supportsImages: !!req.body.supportsImages,
        reasoningEffort: req.body.reasoningEffort ?? null,
        temperature: req.body.temperature ?? null,
        contextSize: req.body.contextSize ?? null,
        maxOutputTokens: req.body.maxOutputTokens ?? null,
        maxToolRounds: req.body.maxToolRounds ?? null,
        costPerInputToken: req.body.costPerInputToken ?? null,
        costPerOutputToken: req.body.costPerOutputToken ?? null,
        createdAt: new Date().toISOString(),
      };
      if (config.provider === 'decision') {
        const parsed = decisionConfigSchema.safeParse(config);
        if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));
        Object.assign(config, parsed.data, {
          isReasoning: false,
          reasoningEffort: null,
          maxToolRounds: null,
          managesContext: false,
          supportsImages: false,
        });
      }
      await saveLlmConfig(config);
      await agentManager.refreshLlmConfigs();
      res.status(201).json(config);
    })
  );

  // Update LLM config — admin only
  router.put(
    '/:id',
    requireRole('admin'),
    validateBody(llmConfigBodySchema),
    asyncHandler(async (req, res) => {
      const existing = await getLlmConfig(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Not found' });

      // If the API key is the masked placeholder, keep the existing key
      const apiKey =
        req.body.apiKey && req.body.apiKey !== '********' ? req.body.apiKey : existing.apiKey;

      const config = {
        ...existing,
        name: req.body.name ?? existing.name,
        provider: req.body.provider ?? existing.provider,
        model: req.body.model ?? existing.model,
        apiKey,
        endpoint: req.body.endpoint ?? existing.endpoint,
        isReasoning: req.body.isReasoning ?? existing.isReasoning,
        managesContext:
          req.body.managesContext !== undefined
            ? !!req.body.managesContext
            : existing.managesContext || false,
        supportsImages:
          req.body.supportsImages !== undefined
            ? !!req.body.supportsImages
            : existing.supportsImages || false,
        reasoningEffort:
          'reasoningEffort' in req.body
            ? req.body.reasoningEffort
            : (existing.reasoningEffort ?? null),
        temperature: 'temperature' in req.body ? req.body.temperature : existing.temperature,
        contextSize: 'contextSize' in req.body ? req.body.contextSize : existing.contextSize,
        maxOutputTokens:
          'maxOutputTokens' in req.body ? req.body.maxOutputTokens : existing.maxOutputTokens,
        maxToolRounds:
          'maxToolRounds' in req.body ? req.body.maxToolRounds : (existing.maxToolRounds ?? null),
        costPerInputToken: req.body.costPerInputToken ?? existing.costPerInputToken,
        costPerOutputToken: req.body.costPerOutputToken ?? existing.costPerOutputToken,
      };
      if (config.provider === 'decision') {
        const parsed = decisionConfigSchema.safeParse(config);
        if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));
        Object.assign(config, parsed.data, {
          isReasoning: false,
          reasoningEffort: null,
          maxToolRounds: null,
          managesContext: false,
          supportsImages: false,
        });
      }
      await saveLlmConfig(config);
      await agentManager.refreshLlmConfigs();
      res.json(config);
    })
  );

  // Delete LLM config — admin only
  router.delete(
    '/:id',
    requireRole('admin'),
    asyncHandler(async (req, res) => {
      const existing = await getLlmConfig(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Not found' });
      await deleteLlmConfig(req.params.id);
      await agentManager.refreshLlmConfigs();
      res.json({ success: true });
    })
  );

  return router;
}
