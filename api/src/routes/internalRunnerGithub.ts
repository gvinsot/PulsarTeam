import express from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { getGitHubCredentialsForAgent } from './github.js';

/** Authenticated by authenticateCoderApiKey at mount. Runners recheck before
 * spawning so persisted credentials cannot outlive a detached plugin. */
export function internalRunnerGithubRoutes() {
  const router = express.Router();
  router.get(
    '/agents/:agentId',
    asyncHandler(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const credentials = await getGitHubCredentialsForAgent(req.params.agentId);
      res.json(credentials ? { configured: true, ...credentials } : { configured: false });
    })
  );
  return router;
}
