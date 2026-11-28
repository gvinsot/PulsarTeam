import { z } from 'zod';
import { validateRemoteUrl } from '../services/remoteMcpFetch.js';

export const socialProvider = z.enum(['instagram', 'youtube']);
export type SocialProvider = z.infer<typeof socialProvider>;
export const socialParams = z.object({ id: z.uuid(), provider: socialProvider });
const clipId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const secret = z.string().trim().min(1).max(8192);
const credentials = z.union([
  z.object({ accessToken: secret }).strict(),
  z.object({ clientId: secret, clientSecret: secret, refreshToken: secret }).strict(),
]);

export const socialSettings = z
  .object({
    catalogUrl: z
      .url()
      .max(2048)
      .refine(value => {
        try {
          validateRemoteUrl(value);
          return true;
        } catch {
          return false;
        }
      }, 'Use a public HTTPS catalog URL without credentials.'),
    intervalHours: z.number().int().min(1).max(8760),
    enabled: z.boolean(),
    alreadyPublished: z.array(clipId).max(5000).optional(),
    credentials: credentials.optional(),
  })
  .strict();

export type SocialSettings = z.infer<typeof socialSettings>;
export const socialDecision = z
  .object({ clipId, decision: z.enum(['published', 'retry']) })
  .strict();
