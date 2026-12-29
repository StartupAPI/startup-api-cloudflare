import { fetchExternal } from '../../externalFetch';
import { readJsonLimited } from '../../limitedBody';
/**
 * Handle autocomplete for the atproto login form. A PDS has no network-wide account index, so prefix
 * search comes from an aggregator (an AppView or a dedicated typeahead service) that answers the
 * de-facto standard `app.bsky.actor.searchActorsTypeahead` XRPC call. We proxy it so the browser only
 * talks to us: the form's CSP stays `connect-src 'self'` and the aggregator never sees visitors' IPs.
 *
 * Hosts are tried in order; one that does not answer usefully (network error, timeout, non-2xx, or a
 * malformed body) is skipped in favor of the next.
 */

/** An aggregator and the hosts its suggestion avatars may load from. */
export interface TypeaheadHost {
  /** Base URL of the aggregator. */
  host: string;
  /** Plain host names (no scheme, port or wildcard) an avatar URL from this aggregator may point at. */
  avatarHosts: string[];
}

/**
 * Default aggregators, tried in this order. Both hand out Bluesky's image CDN for avatars. An
 * aggregator decides what URL it puts in `avatar`, so each is tied to the hosts it is known to use:
 * the visitor's browser loads the image directly, and must not be sent to a host of someone's choosing.
 */
export const DEFAULT_TYPEAHEAD_HOSTS: TypeaheadHost[] = [
  { host: 'https://public.api.bsky.app', avatarHosts: ['cdn.bsky.app'] },
  { host: 'https://typeahead.waow.tech', avatarHosts: ['cdn.bsky.app'] },
];

/**
 * The configured list as aggregators with their avatar hosts. A bare URL that is one of the defaults
 * gets that default's avatar hosts; any other bare URL gets none (its avatars are dropped, and the
 * warning tells the owner which host to list).
 */
export function resolveTypeaheadHosts(configured: (string | TypeaheadHost)[]): TypeaheadHost[] {
  return configured.map((entry) => {
    if (typeof entry !== 'string') return { host: entry.host, avatarHosts: entry.avatarHosts.map((h) => h.toLowerCase()) };
    const known = DEFAULT_TYPEAHEAD_HOSTS.find((d) => new URL(d.host).origin === new URL(entry).origin);
    return { host: entry, avatarHosts: known ? [...known.avatarHosts] : [] };
  });
}

/** Every avatar host of the configured aggregators, for the form's `img-src`. */
export function typeaheadAvatarHosts(hosts: TypeaheadHost[]): string[] {
  return [...new Set(hosts.flatMap((h) => h.avatarHosts))].sort();
}

/** Aggregator and avatar host pairs already warned about, so a busy form logs each once per isolate. */
const warnedAvatarHosts = new Set<string>();
const MAX_WARNED = 200;

/** The avatar URL if it is `https:` on one of the aggregator's avatar hosts, otherwise undefined. */
function allowedAvatar(raw: unknown, aggregator: TypeaheadHost): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_AVATAR_URL_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  // No credentials and no port: the form's CSP names host names only.
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  if (aggregator.avatarHosts.includes(url.hostname.toLowerCase())) return url.toString();
  const key = `${aggregator.host} ${url.hostname}`;
  if (!warnedAvatarHosts.has(key) && warnedAvatarHosts.size < MAX_WARNED) {
    warnedAvatarHosts.add(key);
    console.warn(
      `[atproto] typeahead host ${aggregator.host} returned an avatar on ${JSON.stringify(url.hostname)}, which is not one of its avatar hosts ` +
        `(${aggregator.avatarHosts.join(', ') || 'none configured'}); the avatar is not shown. ` +
        'To show it, list the host in providers.atproto.typeahead: { host, avatarHosts }.',
    );
  }
  return undefined;
}

/** For tests: forget which hosts were warned about. */
export function resetTypeaheadWarnings(): void {
  warnedAvatarHosts.clear();
}

/** How long to wait for one host before moving on to the next. */
const HOST_TIMEOUT_MS = 2500;
/** Suggestions returned per query. */
const TYPEAHEAD_LIMIT = 5;
/** Longest avatar URL passed on to the form. */
const MAX_AVATAR_URL_LENGTH = 2048;
/** Longest query forwarded upstream (handles are DNS names, but nobody types 253 characters). */
const MAX_QUERY_LENGTH = 100;

/** A suggestion, trimmed to what the form shows. */
export interface TypeaheadActor {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
}

/**
 * Normalize what the user typed into a search term, or null when there is nothing worth searching:
 * empty input, a DID (already exact), or something too long to be a handle prefix.
 */
export function normalizeTypeaheadQuery(raw: string | null): string | null {
  const q = (raw ?? '').trim().replace(/^@/, '');
  if (!q || q.startsWith('did:') || q.length > MAX_QUERY_LENGTH) return null;
  return q;
}

/**
 * Keep only well-formed actors and only the fields the form shows. An avatar is kept only when it is
 * on one of the aggregator's own avatar hosts.
 */
function sanitizeActors(body: unknown, aggregator: TypeaheadHost): TypeaheadActor[] | null {
  const actors = (body as { actors?: unknown } | null)?.actors;
  if (!Array.isArray(actors)) return null;
  const result: TypeaheadActor[] = [];
  for (const actor of actors) {
    if (!actor || typeof actor.did !== 'string' || typeof actor.handle !== 'string') continue;
    if (actor.handle === 'handle.invalid') continue; // the handle no longer resolves; it can't log in
    const item: TypeaheadActor = { did: actor.did, handle: actor.handle };
    if (typeof actor.displayName === 'string' && actor.displayName.trim()) item.displayName = actor.displayName.trim();
    const avatar = allowedAvatar(actor.avatar, aggregator);
    if (avatar) item.avatar = avatar;
    result.push(item);
    if (result.length === TYPEAHEAD_LIMIT) break;
  }
  return result;
}

/**
 * Search the hosts in order and return the first useful answer, or null when every host failed.
 * An empty list from a host that did answer is a valid answer and stops the search.
 */
export async function searchActorsTypeahead(hosts: TypeaheadHost[], q: string): Promise<TypeaheadActor[] | null> {
  for (const aggregator of hosts) {
    const host = aggregator.host;
    const url = new URL('/xrpc/app.bsky.actor.searchActorsTypeahead', host);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(TYPEAHEAD_LIMIT));
    try {
      const res = await fetchExternal(url, { headers: { Accept: 'application/json' } }, { timeoutMs: HOST_TIMEOUT_MS });
      if (!res.ok) {
        console.warn(`[atproto] typeahead host ${host} answered ${res.status}, trying the next one`);
        continue;
      }
      const actors = sanitizeActors(await readJsonLimited(res, 64 * 1024), aggregator);
      if (actors) return actors;
      console.warn(`[atproto] typeahead host ${host} returned a malformed body, trying the next one`);
    } catch (e) {
      console.warn(`[atproto] typeahead host ${host} failed (${e instanceof Error ? e.message : String(e)}), trying the next one`);
    }
  }
  return null;
}
