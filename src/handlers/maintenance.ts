import { z } from 'zod';

import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import { KNOWN_PROVIDERS } from '../auth/tokenPolicy';
import { fromBase64Url, MIN_SECRET_LENGTH, toBase64Url } from '../crypto/keys';
import { getUserFromSession, isAdmin } from './utils';

const ReencryptSchema = z
  .object({
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    dryRun: z.boolean().optional(),
    clearUndecryptable: z.boolean().optional(),
  })
  .strict();

/** Constant-time string comparison. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A system admin's session, or `Authorization: Bearer <MAINTENANCE_TOKEN>` for scripts. */
async function authorized(request: Request, env: StartupAPIEnv, cookieManager: CookieManager): Promise<boolean> {
  const auth = request.headers.get('Authorization');
  if (auth?.startsWith('Bearer ')) {
    return (
      !!env.MAINTENANCE_TOKEN && env.MAINTENANCE_TOKEN.length >= MIN_SECRET_LENGTH && timingSafeEqual(auth.slice(7), env.MAINTENANCE_TOKEN)
    );
  }
  const user = await getUserFromSession(request, env, cookieManager);
  return !!user && isAdmin(user, env) && !user.impersonator;
}

interface Cursor {
  /** Index into KNOWN_PROVIDERS. */
  p: number;
  /** Last subject_id done in that provider. */
  a?: string;
}

const encodeCursor = (c: Cursor) => toBase64Url(new TextEncoder().encode(JSON.stringify(c)));
function decodeCursor(value: string | undefined): Cursor {
  if (!value) return { p: 0 };
  const c = JSON.parse(new TextDecoder().decode(fromBase64Url(value))) as Cursor;
  if (!Number.isInteger(c.p) || c.p < 0 || c.p >= KNOWN_PROVIDERS.length) throw new Error('Invalid cursor');
  return c;
}

/**
 * Maintenance API for key rotation (`USERS_PATH/admin/api/maintenance/…`):
 *
 *   GET  keys       which key settings are configured (never their values)
 *   POST reencrypt  { cursor?, limit?, dryRun?, clearUndecryptable? } → re-encrypt one batch of stored
 *                   provider tokens under the current key; returns counts and the next cursor (null when
 *                   every provider is done). Call repeatedly; scripts/reencrypt-stored-data.mjs does.
 */
export async function handleMaintenance(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
): Promise<Response> {
  if (!(await authorized(request, env, cookieManager))) return new Response('Forbidden', { status: 403 });
  const action = url.pathname.slice(`${usersPath}admin/api/maintenance/`.length);
  const noStore = { 'Cache-Control': 'no-store' };

  if (action === 'keys' && request.method === 'GET') {
    return Response.json(
      {
        session_secret: !!env.SESSION_SECRET,
        session_secret_strong: (env.SESSION_SECRET ?? '').length >= MIN_SECRET_LENGTH,
        session_secret_previous: !!env.SESSION_SECRET_PREVIOUS,
        token_encryption_key: !!env.TOKEN_ENCRYPTION_KEY,
        token_encryption_key_previous: !!env.TOKEN_ENCRYPTION_KEY_PREVIOUS,
        tokens_encrypted_with: env.TOKEN_ENCRYPTION_KEY ? 'TOKEN_ENCRYPTION_KEY' : 'SESSION_SECRET',
      },
      { headers: noStore },
    );
  }

  if (action === 'reencrypt' && request.method === 'POST') {
    let options: z.infer<typeof ReencryptSchema>;
    let cursor: Cursor;
    try {
      const text = await request.text();
      options = ReencryptSchema.parse(text ? JSON.parse(text) : {});
      cursor = decodeCursor(options.cursor);
    } catch (e) {
      return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
    }
    const provider = KNOWN_PROVIDERS[cursor.p];
    const batch = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider)).reencrypt({
      after: cursor.a,
      limit: options.limit,
      dryRun: options.dryRun,
      clearUndecryptable: options.clearUndecryptable,
    });
    const next: Cursor | null = batch.cursor
      ? { p: cursor.p, a: batch.cursor }
      : cursor.p + 1 < KNOWN_PROVIDERS.length
        ? { p: cursor.p + 1 }
        : null;
    const { cursor: _done, ...counts } = batch;
    return Response.json({ provider, ...counts, cursor: next ? encodeCursor(next) : null, done: !next }, { headers: noStore });
  }

  return new Response('Not Found', { status: 404 });
}
