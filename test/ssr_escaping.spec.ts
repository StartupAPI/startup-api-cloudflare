import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { decode } from 'he';
import { CookieManager } from '../src/CookieManager';
import { renderSSR } from '../src/handlers/ssr';

const XSS_NAME = `<img src=x onerror="alert('name')">`;
const XSS_HANDLE = `evil.test"><script>alert('handle')</script>`;
const XSS_ACCOUNT = `</h2><script>alert('account')</script>`;

async function sessionCookie(userId: DurableObjectId): Promise<string> {
  const { sessionId } = await env.USER.get(userId).createSession({ provider: 'google' });
  return `__Host-session_id=${await new CookieManager('dev-secret').encrypt(`${sessionId}:${userId.toString()}`)}`;
}

/** Read a `data-*` attribute from rendered HTML and decode it the way the browser's dataset would. */
function dataAttr(html: string, name: string): string {
  const match = html.match(new RegExp(`${name}="([^"]*)"`));
  if (!match) throw new Error(`missing ${name}`);
  return decode(match[1]);
}

describe('renderSSR', () => {
  it('escapes every value except *_html markup', () => {
    const out = renderSSR('<p title="{{ssr:a}}">{{ssr:a}}</p>{{ssr:list_html}}{{ssr:missing}}', {
      a: `"><script>x</script>`,
      list_html: '<li>ok</li>',
    });
    expect(out).toBe(
      '<p title="&quot;&gt;&lt;script&gt;x&lt;/script&gt;">&quot;&gt;&lt;script&gt;x&lt;/script&gt;</p><li>ok</li>{{ssr:missing}}',
    );
  });
});

describe('server-rendered pages escape user-controlled values', () => {
  it('profile page: name, email and atproto handle', async () => {
    const id = env.USER.newUniqueId();
    const stub = env.USER.get(id);
    await stub.updateProfile({ name: XSS_NAME, email: `"><svg onload=alert(1)>` });
    await env.CREDENTIAL.get(env.CREDENTIAL.idFromName('atproto')).put({
      user_id: id.toString(),
      subject_id: 'did:plc:xssaaaaaaaaaaaaaaaaaaaaa',
      profile_data: { handle: XSS_HANDLE },
    });
    await stub.addCredential('atproto', 'did:plc:xssaaaaaaaaaaaaaaaaaaaaa');

    const res = await SELF.fetch('http://example.com/users/profile', { headers: { Cookie: await sessionCookie(id) } });
    const html = await res.text();

    expect(html).not.toContain(XSS_NAME);
    expect(html).not.toContain(`<script>alert('handle')`);
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;img src=x onerror=');
    // The JSON blob still round-trips to the original value for the page script.
    expect(JSON.parse(dataAttr(html, 'data-ssr-profile')).profile.name).toBe(XSS_NAME);
  });

  it("accounts page: another member's name and the account name", async () => {
    const adminId = env.USER.newUniqueId();
    const adminStub = env.USER.get(adminId);
    await adminStub.updateProfile({ name: 'Account Admin' });

    const attackerId = env.USER.newUniqueId();
    await env.USER.get(attackerId).updateProfile({ name: XSS_NAME });

    const accountId = env.ACCOUNT.newUniqueId();
    const accountStub = env.ACCOUNT.get(accountId);
    await accountStub.updateInfo({ name: XSS_ACCOUNT });
    await accountStub.addMember(adminId.toString(), 1);
    await accountStub.addMember(attackerId.toString(), 0);
    await adminStub.switchAccount(accountId.toString());

    const res = await SELF.fetch('http://example.com/users/accounts', { headers: { Cookie: await sessionCookie(adminId) } });
    const html = await res.text();

    expect(html).not.toContain(XSS_NAME);
    expect(html).not.toContain(`<script>alert('account')`);
    expect(html).toContain('&lt;img src=x onerror=');
    expect(html).toMatch(/data-user-id="[0-9a-f]+" onclick="removeMember\(this\.dataset\.userId\)"/);
    const members = JSON.parse(dataAttr(html, 'data-ssr-members'));
    expect(members.find((m: { user_id: string }) => m.user_id === attackerId.toString()).name).toBe(XSS_NAME);
  });
});
