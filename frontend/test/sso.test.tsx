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
  test: null,
  redirectUri: 'https://architecture.example.com/auth/callback',
};
const on: SsoSettings = { ...off, enabled: true, settings: provider, hasClientSecret: true };
const test = {
  id: '22222222-2222-4222-8222-222222222222',
  expiresAt: '2026-12-01T14:32:00.000Z',
  signsOut: true,
};
const until = new Date(test.expiresAt).toLocaleTimeString([], {
  hour: '2-digit',
  minute: '2-digit',
});
const offTested: SsoSettings = { ...off, draft: provider, test };
const onTested: SsoSettings = { ...on, draft: provider, test: { ...test, signsOut: false } };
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
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
/** The hint that says why Turn on (or Save) can't be used: its accessible description. */
const hintOf = (each: HTMLElement) =>
  document.getElementById(each.getAttribute('aria-describedby') ?? '')?.textContent ?? null;
const available = (each: HTMLElement) => each.getAttribute('aria-disabled') !== 'true';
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
    expect(screen.queryByRole('button', { name: 'Test' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();

    fireEvent.click(sso);
    expect(fields().disabled).toBe(false);
    expect(addUser().disabled).toBe(true);
    expect(editUser().disabled).toBe(true);
    expect(screen.getByText(/SSO isn.t on yet/).closest('[role="status"]')).toBeTruthy();
    expect(button('Test').className).toBe('btn primary');
    const turnOn = button('Turn on');
    expect(turnOn.className).toBe('btn');
    expect(turnOn.disabled).toBe(false);
    expect(available(turnOn)).toBe(false);
    expect(hintOf(turnOn)).toBe('Test the settings before you turn SSO on.');
    fireEvent.click(turnOn);
    expect(screen.queryByRole('dialog')).toBeNull();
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
    expect(button('Test').className).toBe('btn primary');
    expect(available(button('Save'))).toBe(false);
    expect(hintOf(button('Save'))).toBe('Test the settings before you save them.');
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
    expect(screen.queryByRole('button', { name: /^(Test|Turn on|Save)$/ })).toBeNull();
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
    // Test is the submit button, so Enter in a field tests too.
    expect(button('Test').type).toBe('submit');
    expect(button('Turn on').type).toBe('button');
    fireEvent.submit(input(/^Issuer/));
    expect(button('Going to the provider…')).toBeTruthy();
    expect(available(button('Turn on'))).toBe(false);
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
    fireEvent.click(button('Test'));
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
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(text);
    expect(document.activeElement).toBe(alert);
    expect(available(button('Turn on'))).toBe(false);
    expect(hintOf(button('Turn on'))).toBe('Test the settings before you turn SSO on.');
    expect((await theSwitch()).checked).toBe(true);
    expect(fields().disabled).toBe(false);
    expect(input(/^Client ID/).value).toBe(provider.clientId);
    // The secret that was tried is kept, for this issuer and client ID only.
    expect(screen.getByText(/Enter one only to replace it/)).toBeTruthy();
    fireEvent.change(input(/^Client ID/), { target: { value: 'another-client' } });
    expect(screen.queryByText(/Enter one only to replace it/)).toBeNull();
    expect(currentLocation()).toBe('/admin/users');
  });

  it('comes back from a successful one with the note focused and Turn on available', async () => {
    open(localAdmin, offTested, '/admin/users?sso=tested');
    const note = await screen.findByText(/The test sign-in worked/);
    expect(note.textContent).toBe(
      `The test sign-in worked and gave you the Admin role. These settings are tested but not in use yet: people still sign in with local users. You can turn SSO on with them until ${until}.`,
    );
    expect(note.closest('[role="status"]')).toBeTruthy();
    expect((await theSwitch()).checked).toBe(true);
    expect(input(/^Issuer/).value).toBe(provider.issuer);
    expect(button('Test').className).toBe('btn');
    expect(button('Turn on').className).toBe('btn primary');
    expect(available(button('Turn on'))).toBe(true);
    expect(hintOf(button('Turn on'))).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(currentLocation()).toBe('/admin/users');
    expect(document.activeElement).toBe(note);
    await expectNoSeriousAxeViolations();
  });

  it('no longer counts once a later one could not be started', async () => {
    let tried = false;
    open(localAdmin, offTested, '/admin/users?sso=tested', ({ url }) => {
      if (url === '/api/sso/test') {
        tried = true;
        return apiError(422, "Couldn't use the provider at this issuer address.");
      }
      return url === '/api/sso' && tried ? Response.json({ ...offTested, test: null }) : undefined;
    });
    await screen.findByText(/tested but not in use yet/);
    fireEvent.click(button('Test'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn.t use the provider/);
    await waitFor(() => {
      expect(button('Turn on').getAttribute('aria-disabled')).toBe('true');
    });
    expect(screen.queryByText(/tested but not in use yet/)).toBeNull();
    expect(input(/^Client ID/).value).toBe(provider.clientId);
  });

  it('says so when the test can not be used any more', async () => {
    open(localAdmin, { ...off, draft: provider }, '/admin/users?sso=tested');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("This test can't be used any more. Test again.");
    expect(document.activeElement).toBe(alert);
    expect(input(/^Issuer/).value).toBe(provider.issuer);
    expect(available(button('Turn on'))).toBe(false);
  });

  it('is still there at a later visit, behind the switch', async () => {
    open(localAdmin, offTested);
    const sso = await theSwitch();
    expect(sso.checked).toBe(false);
    expect(screen.queryByText(/The test sign-in worked/)).toBeNull();
    fireEvent.click(sso);
    expect(screen.getByText(/The test sign-in worked/)).toBeTruthy();
    expect(available(button('Turn on'))).toBe(true);
  });

  it('no longer counts for edited settings, until the edit is undone', async () => {
    open(admin, onTested);
    await theSwitch();
    const save = button('Save');
    expect(available(save)).toBe(true);
    const edits: [RegExp | string, string, string][] = [
      [/^Issuer/, 'https://idp.example.com/other', provider.issuer],
      [/^Client ID/, 'another-client', provider.clientId],
      [/^Client secret/, 'made-up-secret', ''],
      [/^Roles claim/, 'other-claim', provider.rolesClaim],
      [/^Value for Admin/, 'other-admins', 'arch-admins'],
      [/^Value for Modeller/, 'other-modellers', 'arch-modellers'],
      [/^Value for Viewer/, 'other-viewers', 'arch-viewers'],
    ];
    for (const [label, changed, original] of edits) {
      fireEvent.change(input(label), { target: { value: changed } });
      expect(available(save)).toBe(false);
      expect(hintOf(save)).toBe(
        'The settings have changed since the test. Test them again before you save them.',
      );
      expect(document.getElementById('sso-on-hint')?.closest('[role="status"]')).toBeTruthy();
      fireEvent.click(save);
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.change(input(label), { target: { value: original } });
      expect(available(save)).toBe(true);
    }
  });
});

describe('turning SSO on with tested settings', () => {
  const confirmDialog = async (name: string, press: string) => {
    fireEvent.click(button(press));
    return screen.findByRole('dialog', { name });
  };

  it.each([
    [
      offTested,
      'Turn on',
      'Turn SSO on?',
      /Everyone is signed out, including you.*local users can't/,
    ],
    [
      { ...onTested, test },
      'Save',
      'Save the new settings?',
      /Everyone is signed out, including you.*new settings/,
    ],
    [onTested, 'Save', 'Save the tested settings?', /Nobody is signed out.*stay connected/],
  ])(
    'says what happens first, and does nothing when cancelled',
    async (sso, press, title, text) => {
      const sent: string[] = [];
      open(admin, sso, '/admin/users?sso=tested', ({ url }) => {
        if (url === '/api/sso/on') sent.push(url);
        return undefined;
      });
      await theSwitch();
      const dialog = await confirmDialog(title, press);
      expect(within(dialog).getByText(text)).toBeTruthy();
      const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
      expect(document.activeElement).toBe(cancel);
      await expectNoSeriousAxeViolations();
      fireEvent.click(cancel);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(button(press));
      fireEvent.keyDown(await confirmDialog(title, press), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(button(press));
      expect(sent).toEqual([]);
    },
  );

  it('sends only the test, once, and loads the app again when everyone is signed out', async () => {
    const sent: unknown[] = [];
    const leave = open(localAdmin, offTested, '/admin/users?sso=tested', ({ url, body }) => {
      if (url !== '/api/sso/on') return undefined;
      sent.push(JSON.parse(String(body)));
      return Response.json({ signedOut: true });
    });
    await theSwitch();
    const dialog = await confirmDialog('Turn SSO on?', 'Turn on');
    const confirm = within(dialog).getByRole('button', { name: 'Turn on' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => {
      expect(leave).toHaveBeenCalledWith('/admin/users');
    });
    // Busy until the page is gone.
    expect(within(dialog).getByRole('button', { name: 'Turning on…' })).toBeTruthy();
    expect(available(within(dialog).getByRole('button', { name: 'Cancel' }))).toBe(false);
    expect(sent).toEqual([{ testId: test.id }]);
  });

  it('stays on the page when nobody is signed out', async () => {
    let saved = false;
    const leave = open(admin, on, '/admin/users?sso=tested', ({ url, method }) => {
      if (url === '/api/sso/on') {
        saved = true;
        return Response.json({ signedOut: false });
      }
      return url === '/api/sso' && method === 'GET'
        ? Response.json(saved ? on : onTested)
        : undefined;
    });
    await theSwitch();
    const dialog = await confirmDialog('Save the tested settings?', 'Save');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    const note = await screen.findByText(
      'The settings are saved and in use. Nobody was signed out.',
    );
    expect(note.closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button('Save'));
    expect(available(button('Save'))).toBe(false);
    expect(hintOf(button('Save'))).toBe('Test the settings before you save them.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(leave).not.toHaveBeenCalled();
    fireEvent.change(input(/^Client ID/), { target: { value: 'another-client' } });
    expect(screen.queryByText(/saved and in use/)).toBeNull();
  });

  it('goes back to testing when the server does not take the test any more', async () => {
    let refused = false;
    let readAgain = false;
    const refusal = 'Made-up refusal. Test the settings again.';
    open(localAdmin, off, '/admin/users?sso=tested', ({ url, method }) => {
      if (url === '/api/sso/on') {
        refused = true;
        return apiError(409, refusal);
      }
      if (url !== '/api/sso' || method !== 'GET') return undefined;
      if (!refused) return Response.json(offTested);
      readAgain = true;
      // Another Admin's test took its place.
      const other = { ...provider, clientId: 'another-client' };
      return Response.json({ ...offTested, draft: other });
    });
    await theSwitch();
    const dialog = await confirmDialog('Turn SSO on?', 'Turn on');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect((await screen.findByRole('alert')).textContent).toBe(refusal);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button('Test'));
    await waitFor(() => {
      expect(readAgain).toBe(true);
    });
    expect(input(/^Client ID/).value).toBe(provider.clientId);
    expect(available(button('Turn on'))).toBe(false);
    expect(hintOf(button('Turn on'))).toBe('Test the settings before you turn SSO on.');
  });

  it('can be tried again in the dialog when the server fails', async () => {
    let fail = true;
    const leave = open(localAdmin, offTested, '/admin/users?sso=tested', ({ url }) => {
      if (url !== '/api/sso/on') return undefined;
      return fail ? apiError(500, 'made-up') : Response.json({ signedOut: true });
    });
    await theSwitch();
    const dialog = await confirmDialog('Turn SSO on?', 'Turn on');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Couldn't turn SSO on. Try again.",
    );
    fail = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => {
      expect(leave).toHaveBeenCalledWith('/admin/users');
    });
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
