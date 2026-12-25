import type { LocalUser, MeResponse, SsoSettings } from '@simplearchitecture/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browser } from '../src/agents/browser';
import {
  admin,
  apiError,
  currentLocation,
  expectNoSeriousAxeViolations,
  renderAt,
  stubApi,
  type Handler,
} from './helpers';

const localAdmin: MeResponse = { ...admin, signIn: 'local' };
const provider = {
  issuer: 'https://idp.example.com/made-up',
  clientId: 'made-up-client',
  rolesClaim: 'groups',
  roleValues: { Admin: 'arch-admins', Modeller: 'arch-modellers', Viewer: 'arch-viewers' },
};
const off: SsoSettings = {
  enabled: false,
  managedBy: 'app',
  recovery: false,
  settings: null,
  hasClientSecret: false,
  draft: null,
  redirectUri: 'https://architecture.example.com/auth/callback',
};
const on: SsoSettings = { ...off, enabled: true, settings: provider, hasClientSecret: true };
const user: LocalUser = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Made-up Admin',
  email: 'made-up.admin@example.com',
  signInName: 'made-up.admin@example.com',
  roles: ['Admin'],
  disabled: false,
  mustChangePassword: false,
  lockedUntil: null,
  createdAt: '2026-12-01T09:00:00.000Z',
};

function open(me: MeResponse, sso: SsoSettings, path = '/admin/users', ...handlers: Handler[]) {
  const leave = vi.spyOn(browser, 'leave').mockImplementation(() => undefined);
  stubApi(me, ...handlers, ({ url, method }) => {
    if (url === '/api/users' && method === 'GET') return Response.json({ users: [user] });
    if (url === '/api/sso' && method === 'GET') return Response.json(sso);
    return undefined;
  });
  renderAt(path);
  return leave;
}

const theSwitch = () => screen.findByRole<HTMLInputElement>('switch', { name: 'SSO enabled' });
const fields = () => screen.getByRole<HTMLFieldSetElement>('group', { name: 'Provider settings' });
const addUser = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Add user' });
const editUser = () =>
  screen.getByRole<HTMLButtonElement>('button', { name: 'Edit Made-up Admin' });
const input = (label: RegExp | string) => screen.getByLabelText<HTMLInputElement>(label);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the SSO switch', () => {
  it('turns the provider fields and the local users on and off, one or the other', async () => {
    open(localAdmin, off);
    const sso = await theSwitch();
    expect(sso.checked).toBe(false);
    expect(fields().disabled).toBe(true);
    expect(addUser().disabled).toBe(false);
    expect(editUser().disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Test and turn on' })).toBeNull();

    fireEvent.click(sso);
    expect(fields().disabled).toBe(false);
    expect(addUser().disabled).toBe(true);
    expect(editUser().disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Test and turn on' })).toBeTruthy();
    expect(screen.getByText(/SSO isn.t on yet/)).toBeTruthy();
    await expectNoSeriousAxeViolations();

    fireEvent.click(sso);
    expect(fields().disabled).toBe(true);
    expect(addUser().disabled).toBe(false);
  });

  it('is on with the settings in use while SSO is on', async () => {
    open(admin, on);
    expect((await theSwitch()).checked).toBe(true);
    expect(input(/^Issuer/).value).toBe(provider.issuer);
    expect(input(/^Value for Admin/).value).toBe('arch-admins');
    expect(input('Client secret').value).toBe('');
    expect(screen.getByText(/Enter one only to replace it/)).toBeTruthy();
    expect(addUser().disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Test and save' })).toBeTruthy();
    await expectNoSeriousAxeViolations();
  });

  it.each([
    ["the host's settings", { ...on, managedBy: 'host' as const }, true, 'OIDC_*'],
    ['SSO_RECOVERY', { ...off, recovery: true }, false, 'SSO_RECOVERY'],
  ])('can not be moved with %s', async (_what, sso, checked, named) => {
    open(admin, sso);
    const control = await theSwitch();
    expect(control.disabled).toBe(true);
    expect(control.checked).toBe(checked);
    expect(fields().disabled).toBe(true);
    expect(screen.getByText(named)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test and/ })).toBeNull();
  });
});

describe('testing SSO', () => {
  it('sends the settings and goes to the provider', async () => {
    const sent: unknown[] = [];
    const location = 'https://idp.example.com/made-up/authorize?made=up';
    const leave = open(localAdmin, off, '/admin/users', ({ url, body }) => {
      if (url !== '/api/sso/test') return undefined;
      sent.push(JSON.parse(String(body)));
      return Response.json({ location });
    });
    fireEvent.click(await theSwitch());
    const values: [RegExp, string][] = [
      [/^Issuer/, provider.issuer],
      [/^Client ID/, provider.clientId],
      [/^Client secret/, 'made-up-secret'],
      [/^Roles claim/, provider.rolesClaim],
      [/^Value for Admin/, 'arch-admins'],
      [/^Value for Modeller/, 'arch-modellers'],
      [/^Value for Viewer/, 'arch-viewers'],
    ];
    for (const [label, value] of values) {
      fireEvent.change(input(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Test and turn on' }));
    await waitFor(() => {
      expect(leave).toHaveBeenCalledWith(location);
    });
    expect(sent).toEqual([{ ...provider, clientSecret: 'made-up-secret' }]);
  });

  it("shows the server's answer when the settings are refused", async () => {
    const leave = open(localAdmin, off, '/admin/users', ({ url }) =>
      url === '/api/sso/test' ? apiError(422, 'Enter the client ID.') : undefined,
    );
    fireEvent.click(await theSwitch());
    fireEvent.click(screen.getByRole('button', { name: 'Test and turn on' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Enter the client ID.');
    expect(leave).not.toHaveBeenCalled();
  });

  it.each([
    ['not-admin', /didn.t give you the Admin role.*Nothing has changed/],
    ['client', /refused the client ID or the client secret.*Nothing has changed/],
    ['sign-in', /didn.t finish.*Nothing has changed/],
    ['expired', /took too long.*Nothing has changed/],
  ])('comes back from a failed one (%s) with what was filled in', async (outcome, text) => {
    open(localAdmin, { ...off, draft: provider }, `/admin/users?sso=${outcome}`);
    expect((await screen.findByRole('alert')).textContent).toMatch(text);
    expect((await theSwitch()).checked).toBe(true);
    expect(fields().disabled).toBe(false);
    expect(input(/^Client ID/).value).toBe(provider.clientId);
    // The secret that was tried is kept, for this issuer and client ID only.
    expect(screen.getByText(/Enter one only to replace it/)).toBeTruthy();
    fireEvent.change(input(/^Client ID/), { target: { value: 'another-client' } });
    expect(screen.queryByText(/Enter one only to replace it/)).toBeNull();
    expect(currentLocation()).toBe('/admin/users');
  });

  it('says when SSO is on', async () => {
    open(admin, on, '/admin/users?sso=on');
    expect(await screen.findByText(/The test sign-in worked/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('turning SSO off', () => {
  it('asks for a local Admin, and leaves SSO on when that is cancelled', async () => {
    const sent: unknown[] = [];
    let refuse = true;
    const leave = open(admin, on, '/admin/users', ({ url, body }) => {
      if (url !== '/api/sso/off') return undefined;
      sent.push(JSON.parse(String(body)));
      if (refuse) return apiError(422, 'This local user is not an Admin.');
      return new Response(null, { status: 204 });
    });
    const sso = await theSwitch();
    fireEvent.click(sso);
    let dialog = await screen.findByRole('dialog', { name: 'Turn SSO off?' });
    expect(sso.checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sso.checked).toBe(true);

    fireEvent.click(sso);
    dialog = await screen.findByRole('dialog', { name: 'Turn SSO off?' });
    const confirm = within(dialog).getByRole('button', { name: 'Turn SSO off' });
    fireEvent.click(confirm);
    expect(sent).toEqual([]);
    const typed = { email: 'made-up.admin@example.com', password: 'made-up-passphrase' };
    fireEvent.change(within(dialog).getByLabelText('Email address'), {
      target: { value: typed.email },
    });
    fireEvent.change(within(dialog).getByLabelText('Password'), {
      target: { value: typed.password },
    });
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'This local user is not an Admin.',
      );
    });
    expect(leave).not.toHaveBeenCalled();
    refuse = false;
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(leave).toHaveBeenCalledWith('/admin/users');
    });
    expect(sent).toEqual([typed, typed]);
  });
});
