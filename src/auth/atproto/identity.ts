/**
 * AT Protocol identity resolution. Given a user-supplied handle or DID we walk the full discovery
 * chain — with NO hardcoded provider/PDS hosts — to find the authorization server that owns the
 * identity:
 *
 *   handle ──▶ DID            (HTTPS `.well-known/atproto-did`, then DNS TXT `_atproto.<handle>` via DoH)
 *   DID    ──▶ DID document   (did:plc via a PLC directory, did:web via the domain's `.well-known`)
 *   DID doc──▶ PDS endpoint   (the `#atproto_pds` service)
 *   PDS    ──▶ auth server    (`.well-known/oauth-protected-resource` → `.well-known/oauth-authorization-server`)
 *
 * The PLC directory and DNS-over-HTTPS resolver are generic, swappable infrastructure (overridable via
 * env), not identity providers — every account hosts its own PDS and authorization server, which we
 * discover dynamically here.
 */

import { dpopFetch } from './crypto';
import { fetchExternal } from '../../externalFetch';
import { readJsonLimited, readTextLimited } from '../../limitedBody';

/**
 * An atproto handle: a DNS name of two or more labels, letters, digits and hyphens only, with a top
 * label that does not start with a digit (https://atproto.com/specs/handle). Nothing else may be put
 * into the URLs we build from it: no port, path, userinfo, IP address or bracket.
 */
const HANDLE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HANDLE_LENGTH = 253;
/** did:plc is `did:plc:` and 24 base32 characters. */
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;
/** One path segment of a did:web (after the host). */
const DID_WEB_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** The handle in its canonical (lowercase) form, or null when it is not a valid handle. */
export function normalizeHandle(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const handle = input.trim().replace(/^@/, '').toLowerCase();
  return handle.length <= MAX_HANDLE_LENGTH && HANDLE.test(handle) ? handle : null;
}

/** Host and path segments of a did:web, or null when it is not one we resolve. */
function parseDidWeb(did: string): { host: string; segments: string[] } | null {
  if (!did.startsWith('did:web:')) return null;
  // The host is a plain DNS name: no port (`%3A`), no percent-encoding, no IP address.
  const [host, ...segments] = did.slice('did:web:'.length).split(':');
  if (!host || !HANDLE.test(host.toLowerCase()) || host.length > MAX_HANDLE_LENGTH) return null;
  if (segments.some((segment) => !DID_WEB_SEGMENT.test(segment) || segment === '.' || segment === '..')) return null;
  return { host: host.toLowerCase(), segments };
}

/** Whether this is a DID we resolve, in a form that is safe to build a URL from. */
export function isValidDid(input: unknown): input is string {
  return typeof input === 'string' && (DID_PLC.test(input) || parseDidWeb(input) !== null);
}

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  pushed_authorization_request_endpoint: string;
  [key: string]: unknown;
}

export interface ResolvedIdentity {
  did: string;
  handle?: string;
  pds: string;
  authServer: AuthServerMetadata;
}

export interface ResolverOptions {
  /** PLC directory base URL for resolving did:plc. Defaults to the canonical https://plc.directory. */
  plcUrl?: string;
  /** DNS-over-HTTPS endpoint (RFC 8484 JSON) for the `_atproto.<handle>` TXT fallback. */
  dohUrl?: string;
}

const DEFAULT_PLC_URL = 'https://plc.directory';
const DEFAULT_DOH_URL = 'https://cloudflare-dns.com/dns-query';

/** Longest display name we keep from a profile record (the lexicon allows 640 bytes). */
const MAX_DISPLAY_NAME_LENGTH = 640;

/** Longest email address we keep from a PDS (the limit of an address, RFC 5321). */
const MAX_EMAIL_LENGTH = 254;

/** Largest discovery document (DID document, PLC entry, server metadata, DoH answer) we read. */
const MAX_DISCOVERY_BYTES = 64 * 1024;

async function fetchJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetchExternal(url, init);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Request to ${url} failed: ${res.status} ${res.statusText}`);
  }
  return readJsonLimited(res, MAX_DISCOVERY_BYTES);
}

/** Resolve a handle to a DID via the HTTPS well-known method, falling back to DNS TXT over DoH. */
async function resolveHandleToDid(handle: string, options: ResolverOptions): Promise<string> {
  // 1. HTTPS well-known (works for any host that serves it; no third-party dependency).
  // Use `redirect: 'manual'` rather than `'error'`: the Cloudflare Workers runtime does not implement
  // the `'error'` redirect mode and throws a TypeError when it is used, which would silently disable
  // this method (and break resolution for *.bsky.social handles, which have no `_atproto` DNS record).
  // With `'manual'`, a redirected response is not followed and `res.ok` is false, so we fall through.
  try {
    const res = await fetchExternal(`https://${handle}/.well-known/atproto-did`, { redirect: 'manual' });
    if (res.ok) {
      const did = (await readTextLimited(res, 1024)).trim();
      if (isValidDid(did)) return did;
    }
  } catch {
    // Fall through to DNS-based resolution.
  }

  // 2. DNS TXT `_atproto.<handle>` via DNS-over-HTTPS.
  try {
    const dohUrl = new URL(options.dohUrl || DEFAULT_DOH_URL);
    dohUrl.searchParams.set('name', `_atproto.${handle}`);
    dohUrl.searchParams.set('type', 'TXT');
    const data = await fetchJson(dohUrl.toString(), { headers: { accept: 'application/dns-json' } });
    for (const answer of data.Answer ?? []) {
      const txt = String(answer.data ?? '').replace(/^"|"$/g, '');
      if (txt.startsWith('did=')) {
        const did = txt.slice(4).trim();
        if (isValidDid(did)) return did;
      }
    }
  } catch {
    // Fall through to the error below.
  }

  throw new Error(`Could not resolve handle "${handle}" to a DID`);
}

/** Fetch and return the DID document for a did:plc or did:web identifier. */
async function resolveDidDocument(did: string, options: ResolverOptions): Promise<any> {
  if (!isValidDid(did)) throw new Error('That is not a DID this site can resolve');
  if (did.startsWith('did:plc:')) {
    const base = (options.plcUrl || DEFAULT_PLC_URL).replace(/\/$/, '');
    return fetchJson(`${base}/${did}`);
  }
  if (did.startsWith('did:web:')) {
    // did:web:example.com[:path...] → https://example.com[/path...]/did.json (or /.well-known/did.json).
    const { host, segments } = parseDidWeb(did)!;
    const path = segments.length ? `/${segments.join('/')}/did.json` : '/.well-known/did.json';
    return fetchJson(`https://${host}${path}`);
  }
  throw new Error(`Unsupported DID method: ${did}`);
}

/** Extract the PDS service endpoint from a DID document. */
function getPdsEndpoint(didDoc: any): string {
  const services: any[] = Array.isArray(didDoc?.service) ? didDoc.service : [];
  const pds = services.find(
    (s) =>
      s?.id === '#atproto_pds' || (typeof s?.id === 'string' && s.id.endsWith('#atproto_pds')) || s?.type === 'AtprotoPersonalDataServer',
  );
  const endpoint = typeof pds?.serviceEndpoint === 'string' ? pds.serviceEndpoint : pds?.serviceEndpoint?.uri;
  if (!endpoint) throw new Error('DID document does not advertise an atproto PDS endpoint');
  return endpoint.replace(/\/$/, '');
}

/**
 * The handle a DID document claims (`at://<handle>`, the first one in alsoKnownAs), if it is a valid
 * handle. It is only a claim: anyone can write any name into their own DID document.
 */
function claimedHandle(didDoc: any): string | undefined {
  const aka: unknown[] = Array.isArray(didDoc?.alsoKnownAs) ? didDoc.alsoKnownAs : [];
  const at = aka.find((a): a is string => typeof a === 'string' && a.startsWith('at://'));
  return (at && normalizeHandle(at.slice('at://'.length))) || undefined;
}

/** Resolve a PDS to its authorization server metadata via the protected-resource indirection. */
async function resolveAuthServer(pds: string): Promise<AuthServerMetadata> {
  const protectedResource = await fetchJson(new URL('/.well-known/oauth-protected-resource', pds).toString());
  const issuer: string | undefined = protectedResource?.authorization_servers?.[0];
  if (!issuer) throw new Error(`PDS ${pds} does not declare an authorization server`);

  const metadata = (await fetchJson(new URL('/.well-known/oauth-authorization-server', issuer).toString())) as AuthServerMetadata;
  // RFC 8414 §3.3: the metadata's `issuer` must be exactly the URL it was discovered from. Without this,
  // a malicious server could claim to be another issuer (e.g. a large PDS host) and pass the later
  // "is this issuer authoritative for the token's `sub`?" check while handing out tokens itself.
  if (metadata.issuer !== issuer) {
    throw new Error(`Authorization server metadata issuer "${metadata.issuer}" does not match "${issuer}"`);
  }
  if (!metadata.authorization_endpoint || !metadata.token_endpoint || !metadata.pushed_authorization_request_endpoint) {
    throw new Error(`Authorization server ${issuer} is missing required OAuth endpoints (PAR is mandatory for atproto)`);
  }
  return metadata;
}

/**
 * Full identity → authorization-server resolution. Accepts a handle (optionally `@`-prefixed) or a DID.
 */
export async function resolveIdentity(input: string, options: ResolverOptions = {}): Promise<ResolvedIdentity> {
  const cleaned = input.trim().replace(/^@/, '');
  if (!cleaned) throw new Error('Empty atproto identifier');

  const isDid = cleaned.startsWith('did:');
  const typedHandle = isDid ? null : normalizeHandle(cleaned);
  if (isDid ? !isValidDid(cleaned) : !typedHandle) {
    throw new Error('That does not look like a handle (such as alice.example.com) or a DID');
  }
  const did = isDid ? cleaned : await resolveHandleToDid(typedHandle!, options);

  const didDoc = await resolveDidDocument(did, options);
  const pds = getPdsEndpoint(didDoc);

  // A handle counts only when both sides agree (https://atproto.com/specs/handle): the DID document
  // names it and the handle resolves back to this DID. A handle that only one side claims is not the
  // account's, and is never shown or stored as if it were.
  const claimed = claimedHandle(didDoc);
  let handle: string | undefined;
  if (claimed && typedHandle) {
    handle = claimed === typedHandle ? claimed : undefined;
  } else if (claimed) {
    try {
      handle = (await resolveHandleToDid(claimed, options)) === did ? claimed : undefined;
    } catch {
      handle = undefined;
    }
  }

  const authServer = await resolveAuthServer(pds);
  return { did, handle, pds, authServer };
}

/**
 * Fetch a public actor profile record from the user's PDS to populate display name and avatar. Best
 * effort: getRecord is an unauthenticated read, and any failure falls back to the handle/DID.
 */
export async function fetchProfile(pds: string, did: string, handle?: string): Promise<{ name?: string; picture?: string }> {
  try {
    const url = new URL('/xrpc/com.atproto.repo.getRecord', pds);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', 'app.bsky.actor.profile');
    url.searchParams.set('rkey', 'self');

    const res = await fetchExternal(url);
    if (!res.ok) return { name: handle };

    const data = (await readJsonLimited(res, MAX_DISCOVERY_BYTES)) as {
      value?: { displayName?: unknown; avatar?: { ref?: { $link?: unknown } } };
    };
    const value = data?.value ?? {};
    const displayName = typeof value.displayName === 'string' ? value.displayName.slice(0, MAX_DISPLAY_NAME_LENGTH) : '';
    let picture: string | undefined;
    const cid = value.avatar?.ref?.$link;
    if (typeof cid === 'string' && cid) {
      const blob = new URL('/xrpc/com.atproto.sync.getBlob', pds);
      blob.searchParams.set('did', did);
      blob.searchParams.set('cid', cid);
      picture = blob.toString();
    }
    return { name: displayName || handle, picture };
  } catch {
    return { name: handle };
  }
}

/**
 * Fetch the authenticated session info (`com.atproto.server.getSession`) from the user's PDS with the
 * DPoP-bound access token. The PDS includes `email`/`emailConfirmed` only when the token was granted
 * the `account:email` permission — without it they are silently omitted (not an error), so every field
 * is optional. Best-effort like fetchProfile: any failure yields `{}` rather than failing the login.
 */
export async function fetchSession(pds: string, accessToken: string, dpopKey: JsonWebKey): Promise<{ email?: string }> {
  try {
    const url = new URL('/xrpc/com.atproto.server.getSession', pds);
    const { res } = await dpopFetch(url.toString(), { method: 'GET' }, dpopKey, undefined, accessToken);
    if (!res.ok) return {};
    // The PDS is a server the account's owner chose, and can be one they run: every field is checked
    // for its type, and none of it is proof of anything (see the callback).
    const data = (await readJsonLimited(res, MAX_DISCOVERY_BYTES)) as { email?: unknown };
    const email = typeof data?.email === 'string' && data.email.length <= MAX_EMAIL_LENGTH ? data.email : undefined;
    return { email };
  } catch {
    return {};
  }
}
