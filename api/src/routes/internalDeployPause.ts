import express, { type Request, type Response } from 'express';
import type { AgentManager } from '../services/agentManager/index.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { validateBody } from '../lib/validate.js';
import { getCurrentEnvironment, isEnvironmentLocked } from '../lib/environment.js';
import { deployPauseBodySchema, deployResumeBodySchema } from '../schemas/deployPause.js';
import {
  getDeployPause,
  isPauseActive,
  pauseForDeploy,
  resumeAfterDeploy,
  stillRunningPausedTasks,
} from '../services/deployPause.js';

/**
 * Deploy pause control (/api/internal/deploy-pause), called by the PulsarCD
 * deploy hooks over the stack's backend overlay — see services/deployPause.ts.
 * Auth is handled by authenticateDeployControl in index.ts.
 *
 * The environment is this replica's own. A hook may name it (`environment`),
 * which is what pins a replica whose environment is not locked yet; naming a
 * different one than a locked replica serves is refused, so a QA hook can
 * never pause production.
 */
export function internalDeployPauseRoutes(agentManager: AgentManager) {
  const router = express.Router();

  const resolveEnv = (req: Request, res: Response): string | null => {
    const requested = (req.body?.environment ?? req.query.environment) as string | undefined;
    const own = getCurrentEnvironment();
    if (!requested) return own;
    const wanted = String(requested).trim().toLowerCase();
    if (isEnvironmentLocked() && wanted !== own) {
      res.status(409).json({ error: `This instance serves environment "${own}", not "${wanted}"` });
      return null;
    }
    return wanted;
  };

  const describe = async (env: string) => {
    const state = await getDeployPause(env, { fresh: true });
    return {
      environment: env,
      paused: isPauseActive(state),
      expired: !!state && !isPauseActive(state),
      state,
      running: stillRunningPausedTasks(state),
    };
  };

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const env = resolveEnv(req, res);
      if (!env) return;
      res.json(await describe(env));
    })
  );

  router.post(
    '/pause',
    validateBody(deployPauseBodySchema),
    asyncHandler(async (req, res) => {
      const env = resolveEnv(req, res);
      if (!env) return;
      const { stopped } = await pauseForDeploy(agentManager, {
        environment: env,
        ttlSeconds: req.body.ttlSeconds,
        reason: req.body.reason ?? null,
      });
      res.json({ ...(await describe(env)), stopped });
    })
  );

  router.post(
    '/resume',
    validateBody(deployResumeBodySchema),
    asyncHandler(async (req, res) => {
      const env = resolveEnv(req, res);
      if (!env) return;
      const result = await resumeAfterDeploy(agentManager, { environment: env });
      res.json({ environment: env, ...result });
    })
  );

  return router;
}
