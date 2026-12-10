#!/usr/bin/env node
/**
 * Re-encrypt StartupAPI's stored data under the current key, after rotating TOKEN_ENCRYPTION_KEY or
 * SESSION_SECRET (see the README's "Rotating keys"). It calls the deployed worker's maintenance API in
 * batches until every provider's stored tokens are done; the keys never leave the worker.
 *
 *   npx startup-api-reencrypt --url https://app.example.com [--dry-run] [--clear-undecryptable] [--batch 200]
 *
 * Authenticates with the MAINTENANCE_TOKEN worker secret, passed as STARTUPAPI_MAINTENANCE_TOKEN in the
 * environment (or --token, which leaves it in your shell history). --users-path if USERS_PATH isn't /users/.
 */

const HELP = `Usage: startup-api-reencrypt --url <worker URL> [options]

Options:
  --url <url>              The deployed app, e.g. https://app.example.com (required)
  --token <token>          MAINTENANCE_TOKEN (default: $STARTUPAPI_MAINTENANCE_TOKEN)
  --users-path <path>      USERS_PATH of the deployment (default: /users/)
  --batch <n>              Rows per request, 1-1000 (default: 200)
  --dry-run                Only count what would change
  --clear-undecryptable    Clear tokens no configured key can decrypt (e.g. after a lost key)
  --help                   Show this help

Exit status: 0 when done and nothing is left undecryptable, 1 otherwise.`;

function parseArgs(argv) {
  const opts = {
    usersPath: '/users/',
    batch: 200,
    dryRun: false,
    clearUndecryptable: false,
    token: process.env.STARTUPAPI_MAINTENANCE_TOKEN,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--url') opts.url = value();
    else if (arg === '--token') opts.token = value();
    else if (arg === '--users-path') opts.usersPath = value();
    else if (arg === '--batch') opts.batch = Number(value());
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--clear-undecryptable') opts.clearUndecryptable = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

export async function run(opts, { fetch = globalThis.fetch, log = console.log } = {}) {
  if (!opts.url) throw new Error('--url is required');
  if (!opts.token) throw new Error("No maintenance token: set STARTUPAPI_MAINTENANCE_TOKEN (the worker's MAINTENANCE_TOKEN secret)");
  if (!Number.isInteger(opts.batch) || opts.batch < 1 || opts.batch > 1000) throw new Error('--batch must be 1-1000');
  const usersPath = opts.usersPath.endsWith('/') ? opts.usersPath : `${opts.usersPath}/`;
  const base = new URL(`${usersPath}admin/api/maintenance/`, opts.url);
  const headers = { Authorization: `Bearer ${opts.token}`, 'Content-Type': 'application/json' };

  const keysRes = await fetch(new URL('keys', base), { headers });
  if (!keysRes.ok) throw new Error(`Maintenance API refused (${keysRes.status}): check --url and the token`);
  const keys = await keysRes.json();
  log(
    `Tokens are encrypted with ${keys.tokens_encrypted_with}` +
      (keys.token_encryption_key_previous || keys.session_secret_previous ? ' (previous keys configured)' : ''),
  );
  if (!keys.session_secret_strong) log('Warning: SESSION_SECRET is shorter than 32 characters.');

  const totals = { scanned: 0, current: 0, reencrypted: 0, encrypted: 0, undecryptable: 0, cleared: 0 };
  let cursor;
  for (;;) {
    const res = await fetch(new URL('reencrypt', base), {
      method: 'POST',
      headers,
      body: JSON.stringify({ cursor, limit: opts.batch, dryRun: opts.dryRun, clearUndecryptable: opts.clearUndecryptable }),
    });
    if (!res.ok) throw new Error(`Re-encryption failed (${res.status}): ${await res.text()}`);
    const batch = await res.json();
    for (const k of Object.keys(totals)) totals[k] += batch[k] ?? 0;
    if (batch.scanned) {
      log(
        `${batch.provider}: ${batch.scanned} credentials, ${batch.reencrypted} re-encrypted, ${batch.encrypted} plaintext encrypted, ${batch.undecryptable} undecryptable`,
      );
    }
    if (batch.done) break;
    cursor = batch.cursor;
  }

  const verb = opts.dryRun ? 'would be' : 'were';
  log(
    `${opts.dryRun ? 'Dry run: ' : ''}${totals.scanned} credentials checked; ${totals.reencrypted} values ${verb} re-encrypted and ` +
      `${totals.encrypted} plaintext values ${verb} encrypted; ${totals.current} already used the current key.`,
  );
  if (totals.undecryptable) {
    log(
      `${totals.undecryptable} values could not be decrypted with any configured key` +
        (totals.cleared ? ` (${totals.cleared} cleared).` : '. Add the missing *_PREVIOUS key, or rerun with --clear-undecryptable.'),
    );
  }
  return totals;
}

const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('reencrypt-stored-data.mjs') ||
  process.argv[1]?.endsWith('startup-api-reencrypt');
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  run(opts)
    .then((totals) => process.exit(totals.undecryptable > totals.cleared ? 1 : 0))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
