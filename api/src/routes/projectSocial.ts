import type { Response, Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { validateBody, validateParams, idParamSchema } from '../lib/validate.js';
import { authorizeProjectAccess } from '../middleware/authz.js';
import { socialDecision, socialParams, socialSettings } from '../schemas/social.js';
import {
  SettingsError,
  configureSocialChannel,
  disconnectSocialChannel,
  readSocialCampaign,
  resolveSocialDelivery,
} from '../services/social/settings.js';

async function sendResult(res: Response, result: Promise<unknown>) {
  try {
    return res.json(await result);
  } catch (error) {
    if (error instanceof SettingsError)
      return res.status(error.status).json({ error: error.message });
    throw error;
  }
}

/**
 * Video campaigns (`/api/projects/:id/social`). Channels belong to a project:
 * reading needs project read access, every mutation needs project admin.
 * Registered last in projectRoutes so `/:id/social/:provider` never shadows
 * the literal `/boards/:boardId/...` routes.
 */
export function registerSocialRoutes(router: Router) {
  router.get(
    '/:id/social',
    validateParams(idParamSchema),
    authorizeProjectAccess('read'),
    asyncHandler((req, res) => sendResult(res, readSocialCampaign(req.params.id)))
  );
  router.put(
    '/:id/social/:provider',
    validateParams(socialParams),
    authorizeProjectAccess('admin'),
    validateBody(socialSettings),
    asyncHandler((req, res) =>
      sendResult(res, configureSocialChannel(req.params.id, req.params.provider, req.body))
    )
  );
  router.delete(
    '/:id/social/:provider',
    validateParams(socialParams),
    authorizeProjectAccess('admin'),
    asyncHandler((req, res) =>
      sendResult(res, disconnectSocialChannel(req.params.id, req.params.provider))
    )
  );
  router.post(
    '/:id/social/:provider/resolve',
    validateParams(socialParams),
    authorizeProjectAccess('admin'),
    validateBody(socialDecision),
    asyncHandler((req, res) =>
      sendResult(
        res,
        resolveSocialDelivery(
          req.params.id,
          req.params.provider,
          req.body.clipId,
          req.body.decision
        )
      )
    )
  );
}
