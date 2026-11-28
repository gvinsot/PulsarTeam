export type SocialProvider = 'instagram' | 'youtube';

export interface SocialChannel {
  provider: SocialProvider;
  catalogUrl: string;
  intervalHours: number;
  enabled: boolean;
  connected: boolean;
  lastStatus: string;
  nextRunAt: string | null;
  accountLabel: string;
  deliveries: { clipId: string; status: string; remoteId: string | null }[];
}

export interface SocialChannelUpdate {
  catalogUrl: string;
  intervalHours: number;
  enabled: boolean;
  alreadyPublished?: string[];
  credentials?:
    { accessToken: string } | { clientId: string; clientSecret: string; refreshToken: string };
}
