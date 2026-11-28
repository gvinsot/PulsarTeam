import type { Response, Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { validateBody, validateParams, idParamSchema } from '../lib/validate.js';
import { authorizeBoardAccess } from '../middleware/authz.js';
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

export function registerSocialRoutes(router: Router) {
  router.get(
    '/:id/social',
    validateParams(idParamSchema),
    authorizeBoardAccess('read'),
    asyncHandler((req, res) => sendResult(res, readSocialCampaign(req.params.id)))
  );
  router.put(
    '/:id/social/:provider',
    validateParams(socialParams),
    authorizeBoardAccess('admin'),
    validateBody(socialSettings),
    asyncHandler((req, res) =>
      sendResult(res, configureSocialChannel(req.params.id, req.params.provider, req.body))
    )
  );
  router.delete(
    '/:id/social/:provider',
    validateParams(socialParams),
    authorizeBoardAccess('admin'),
    asyncHandler((req, res) =>
      sendResult(res, disconnectSocialChannel(req.params.id, req.params.provider))
    )
  );
  router.post(
    '/:id/social/:provider/resolve',
    validateParams(socialParams),
    authorizeBoardAccess('admin'),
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
