/**
 * Where the package's pages and routes live on the site. Everything the worker builds (links, form
 * actions, redirects, avatar URLs, route checks) takes it from {@link resolveUsersPath}; nothing else
 * in `src/` writes `/users/` (a lint rule in `eslint.config.mjs` refuses it).
 */
export const DEFAULT_USERS_PATH = '/users/';

/**
 * The directory of the package's own files in the assets (`public/users/`). It is always `/users/`,
 * whatever USERS_PATH is: requests under USERS_PATH are mapped onto it to fetch a file.
 */
export const ASSETS_USERS_DIR = '/users/';

/**
 * USERS_PATH as one canonical spelling: a leading and a trailing `/`, no repeated slashes. Every route
 * check is `pathname.startsWith(usersPath + '...')`, so a value written without its trailing slash
 * (`/auth`) would otherwise match `/authx/...` and miss every route that needs the slash.
 */
export function resolveUsersPath(env: { USERS_PATH?: string }): string {
  const raw = (env.USERS_PATH ?? '').trim();
  if (!raw) return DEFAULT_USERS_PATH;
  const path = `/${raw}/`.replace(/\/{2,}/g, '/');
  return path;
}
