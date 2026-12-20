import { createHmac } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { readSecret } from '../secrets.js';
import { constantTimeEquals } from '../lib/crypto.js';

/** HMAC label of the token derived from JWT_SECRET (mirrored in devops/deploy-pause.sh). */
export const DEPLOY_CONTROL_DERIVATION_LABEL = 'pulsarteam-deploy-control';

/**
 * The token the deploy hooks present on /api/internal/deploy-pause.
 *
 * Deliberately NOT the CODER_API_KEY: that key sits in every runner container,
 * where agents run arbitrary code, and an agent must not be able to freeze the
 * board. DEPLOY_CONTROL_TOKEN, when set, is used verbatim; otherwise the token
 * is HMAC-SHA256(JWT_SECRET, label) — JWT_SECRET is only injected into the API
 * and is present in the deployment environment the hooks run in, so no extra
 * configuration is needed. Empty when neither secret is set (route disabled).
 */
export function expectedDeployControlToken(): string {
  const explicit = readSecret('DEPLOY_CONTROL_TOKEN');
  if (explicit) return explicit;
  const jwtSecret = readSecret('JWT_SECRET');
  if (!jwtSecret) return '';
  return createHmac('sha256', jwtSecret).update(DEPLOY_CONTROL_DERIVATION_LABEL).digest('hex');
}

export function authenticateDeployControl(
  req: Request,
  res: Response,
  next: NextFunction
): Response | void {
  const authHeader = req.headers.authorization;
  const provided =
    typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
  if (!provided) {
    return res.status(401).json({ error: 'Missing deploy control token (Authorization: Bearer)' });
  }
  const expected = expectedDeployControlToken();
  if (!expected) {
    return res.status(503).json({ error: 'Deploy control is not configured' });
  }
  if (!constantTimeEquals(provided, expected)) {
    return res.status(403).json({ error: 'Invalid deploy control token' });
  }
  next();
}
