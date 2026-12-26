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
  ENVIRONMENT?: string;
  // atproto has no credentials; this per-deployment flag enables it without touching the factory
  // config (truthy = "true"/"1"/"yes"/"on"). A factory `atproto: { enabled: false }` still overrides it.
  ATPROTO_ENABLED?: string | boolean;
  // Local development in Safari only: truthy sends cookies without `Secure` on plain http://localhost,
  // 127.0.0.1 and [::1] (Safari drops `Secure` cookies there). Never changes https or other hosts.
  INSECURE_LOOPBACK_COOKIES?: string | boolean;
  // Local development and automated tests only: truthy offers a "Test login" that logs in as a made-up
  // user, on plain http://localhost, 127.0.0.1 and [::1] only. A worker reached over https never offers it.
  INSECURE_TEST_LOGIN?: string | boolean;
  // Optional Cloudflare Images binding. When present, avatars are resized and re-encoded with it before
  // they are stored; when absent they are stored as uploaded (checked, small, displayable types only).
  IMAGES?: ImagesBinding;
} & Env;
