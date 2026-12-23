export type StartupAPIEnv = {
  ORIGIN_URL?: URL;
  // Optional service binding to the origin Worker. When set, origin requests go through it instead of
  // the public internet, so the origin can have no public URL at all. ORIGIN_URL becomes optional.
  ORIGIN?: Fetcher;
  // Optional secret sent to the origin as X-StartupAPI-Origin-Secret on every request, so an origin with
  // a public URL can refuse requests that didn't come through this worker. Set it as a Wrangler secret.
  ORIGIN_SECRET?: string;
  USERS_PATH: string;
  AUTH_ORIGIN: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  TWITCH_CLIENT_ID: string;
  TWITCH_CLIENT_SECRET: string;
  PATREON_CLIENT_ID: string;
  PATREON_CLIENT_SECRET: string;
  PATREON_WEBHOOK_SECRET?: string;
  ADMIN_IDS: string;
  SESSION_SECRET: string;
  // Optional dedicated secret for encrypting stored provider tokens. Without it, the token key derives
  // from SESSION_SECRET. Adding it later is safe: tokens encrypted under SESSION_SECRET still decrypt.
  TOKEN_ENCRYPTION_KEY?: string;
  // Key rotation (see README "Rotating keys"): the previous values, accepted for decryption only, until
  // stored data has been re-encrypted and old cookies have been re-issued.
  SESSION_SECRET_PREVIOUS?: string;
  TOKEN_ENCRYPTION_KEY_PREVIOUS?: string;
  // Bearer token for the maintenance API (scripts/reencrypt-stored-data.mjs). Unset = admin sessions only.
  MAINTENANCE_TOKEN?: string;
  ENVIRONMENT?: string;
  // atproto has no credentials; this per-deployment flag enables it without touching the factory
  // config (truthy = "true"/"1"/"yes"/"on"). A factory `atproto: { enabled: false }` still overrides it.
  ATPROTO_ENABLED?: string;
  // Optional Cloudflare Images binding. When present, avatars are resized and re-encoded with it before
  // they are stored; when absent they are stored as uploaded (checked, small, displayable types only).
  IMAGES?: ImagesBinding;
} & Env;
