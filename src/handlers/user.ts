import { StartupAPIEnv } from '../StartupAPIEnv';
import { CookieManager } from '../CookieManager';
import type { ProviderConfigs } from '../auth/providers';
import { readCredentialTokens, revokeTokens } from '../auth/revoke';
import { getUserFromSession, checkAndClearStaleSession, isAdmin } from './utils';
import { MAX_API_BODY_BYTES, readJsonLimited } from '../limitedBody';
import { Plan } from '../billing/Plan';
import { billingVisibleTo } from '../billing/visibility';
import { ProfileSelfUpdateSchema } from '../schemas/user';
import { DeleteCredentialSchema } from '../schemas/credential';
import { Feature } from '../features/Feature';
import { resolveUserFeatures, enabledIds } from '../features/resolve';
import { avatarErrorResponse, avatarResponse, processAvatar, readAvatarUpload } from '../images/avatar';

import { DEFAULT_USERS_PATH } from '../usersPath';
import { verifiedCurrentAccount } from '../accounts/membership';

export async function handleMe(request: Request, env: StartupAPIEnv, cookieManager: CookieManager): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Unauthorized', { status: 401 }));
  }

  const { id: doId, profile: initialProfile, credential } = user;

  try {
    const id = env.USER.idFromString(doId);
    const userStub = env.USER.get(id);

    const data: any = {
      valid: true,
      profile: { ...initialProfile },
      credential,
      plans: Plan.getAll(),
    };

    const image = await userStub.hasImage('avatar');
    if (image) {
      const usersPath = env.USERS_PATH || DEFAULT_USERS_PATH;
      data.profile.picture = usersPath + 'me/avatar';
    } else {
      data.profile.picture = null;
    }

    data.is_admin = isAdmin({ id: doId, profile: data.profile, credential }, env);

    data.is_impersonated = !!user.impersonator;

    // Fetch credentials
    data.credentials = await userStub.listCredentials();

    // Fetch memberships to find current account
    // Confirmed by the account: the user's own copy can still list an account they have left.
    const currentMembership = await verifiedCurrentAccount(env, doId);

    // Feature flags enabled for this user (only contextual features read DO data)
    data.features = enabledIds(await resolveUserFeatures(env, doId, Feature.getAll(), currentMembership?.account_id ?? null));

    if (currentMembership) {
      const accountId = env.ACCOUNT.idFromString(currentMembership.account_id);
      const accountStub = env.ACCOUNT.get(accountId);
      const accountInfo = await accountStub.getInfo();
      // Billing status is for the account's admins; other members get the plan only.
      const seesBilling = currentMembership.role === 1 || data.is_admin;
      const billing = billingVisibleTo(await accountStub.getBillingInfo(), seesBilling);
      data.account = {
        ...accountInfo,
        billing,
        id: currentMembership.account_id,
        role: currentMembership.role,
      };
    }

    return Response.json(data);
  } catch (_e) {
    return new Response('Unauthorized', { status: 401 });
  }
}

export async function handleUpdateProfile(request: Request, env: StartupAPIEnv, cookieManager: CookieManager): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Unauthorized', { status: 401 }));
  }

  try {
    const profileData = await readJsonLimited(request, MAX_API_BODY_BYTES);
    const validatedData = ProfileSelfUpdateSchema.parse(profileData);
    const userStub = env.USER.get(env.USER.idFromString(user.id));
    await userStub.updateProfile(validatedData);
    // The admin index holds a copy of the name, for its list and search.
    if (typeof validatedData.name === 'string' && validatedData.name) {
      await env.SYSTEM.get(env.SYSTEM.idFromName('global')).updateUserIndex(user.id, { name: validatedData.name });
    }

    return Response.json({ success: true });
  } catch (e) {
    return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
  }
}

export async function handleListCredentials(request: Request, env: StartupAPIEnv, cookieManager: CookieManager): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Unauthorized', { status: 401 }));
  }

  const userStub = env.USER.get(env.USER.idFromString(user.id));
  return Response.json(await userStub.listCredentials());
}

export async function handleDeleteCredential(
  request: Request,
  env: StartupAPIEnv,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs = {},
  usersPath = DEFAULT_USERS_PATH,
): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Unauthorized', { status: 401 }));
  }

  try {
    const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
    const { provider, subject_id: subjectId } = DeleteCredentialSchema.parse(data);
    const userStub = env.USER.get(env.USER.idFromString(user.id));

    const credentials: { provider: string; subject_id: string }[] = await userStub.listCredentials();
    const target = credentials.find((c) => c.provider === provider && String(c.subject_id) === subjectId);
    if (!target) return new Response('No such login method', { status: 404 });

    // The tokens are revoked at the provider only once the removal has gone through: deleteCredential
    // refuses the last login method, also when two removals race, and a method that stays must keep
    // working tokens. They are read first because removing the credential deletes our copy.
    const tokens = await readCredentialTokens(env, provider, subjectId);
    const result = await userStub.deleteCredential(provider, subjectId);
    const origin = env.AUTH_ORIGIN ? new URL(env.AUTH_ORIGIN).origin : new URL(request.url).origin;
    await revokeTokens(env, providerConfigs, origin, usersPath, provider, tokens);

    return Response.json(result);
  } catch (e) {
    return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
  }
}

export async function handleMeImage(request: Request, env: StartupAPIEnv, type: string, cookieManager: CookieManager): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Unauthorized', { status: 401 }));
  }

  try {
    const id = env.USER.idFromString(user.id);
    const stub = env.USER.get(id);

    if (request.method === 'PUT') {
      try {
        const avatar = await processAvatar(env, await readAvatarUpload(request));
        await stub.storeImage(type, avatar.bytes, avatar.contentType);
      } catch (e) {
        return avatarErrorResponse(e);
      }
      return Response.json({ success: true });
    }

    if (request.method === 'DELETE') {
      await stub.deleteImage(type);
      return Response.json({ success: true });
    }

    return handleUserImage(request, env, user.id, type, cookieManager);
  } catch (e) {
    console.error('[handleMeImage] Error:', e instanceof Error ? e.message : String(e), e instanceof Error ? e.stack : '');
    return new Response(`Error fetching image: ${e instanceof Error ? e.message : String(e)}`, { status: 500 });
  }
}

export async function handleUserImage(
  request: Request,
  env: StartupAPIEnv,
  userId: string,
  type: string,
  _cookieManager: CookieManager,
): Promise<Response> {
  try {
    const id = env.USER.idFromString(userId);
    const stub = env.USER.get(id);

    const image = await stub.getImage(type);
    if (!image) return new Response('Not Found', { status: 404 });
    return avatarResponse(image);
  } catch (_e) {
    return new Response('Error fetching image', { status: 500 });
  }
}
