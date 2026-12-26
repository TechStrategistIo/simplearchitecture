import type { LocalUser, MeResponse, SsoSettings } from '@simplearchitecture/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { SignedOutPage } from '../src/routes/SignedOutPage';
import {
  admin,
  apiError,
  expectNoSeriousAxeViolations,
  renderAt,
  requests,
  stubApi,
  type Handler,
} from './helpers';

const localAdmin: MeResponse = { ...admin, signIn: 'local' };
const localMethod: Handler = ({ url }) =>
  url === '/api/sign-in-method'
    ? Response.json({ method: 'local', firstSignIn: false })
    : undefined;
const firstTime: Handler = ({ url }) =>
  url === '/api/sign-in-method' ? Response.json({ method: 'local', firstSignIn: true }) : undefined;
const signedOut = () => apiError(401, 'Unauthorized');

const ssoOff: SsoSettings = {
  enabled: false,
  managedBy: 'app',
  recovery: false,
  settings: null,
  hasClientSecret: false,
  draft: null,
  test: null,
  redirectUri: 'https://architecture.example.com/auth/callback',
};

const madeUpUsers: LocalUser[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Made-up Admin',
    email: 'made-up.admin@example.com',
    signInName: 'made-up.admin@example.com',
    roles: ['Admin', 'Viewer'],
    disabled: false,
    mustChangePassword: false,
    lockedUntil: null,
    createdAt: '2026-12-01T09:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Made-up Viewer',
    email: 'made-up.viewer@example.com',
    signInName: 'made-up.viewer@example.com',
    roles: ['Viewer'],
    disabled: true,
    mustChangePassword: true,
    lockedUntil: null,
    createdAt: '2026-12-01T09:05:00.000Z',
  },
];

function bodyOf(body: unknown): unknown {
  return JSON.parse(String(body)) as unknown;
}

function renderSignedOut(onSignedIn: () => void) {
  return render(
    <MemoryRouter initialEntries={['/viewing']}>
      <SignedOutPage onSignedIn={onSignedIn} />
    </MemoryRouter>,
  );
}

/** The roles ticked in the user dialog. */
function ticked(dialog: HTMLElement): (string | null)[] {
  return within(within(dialog).getByRole('group', { name: /^Roles/ }))
    .getAllByRole<HTMLInputElement>('checkbox')
    .filter((box) => box.checked)
    .map((box) => box.getAttribute('aria-label'));
}

describe('signing in with local users', () => {
  it('shows an email address and password form instead of the Sign in link', async () => {
    stubApi(signedOut, localMethod);
    renderAt('/viewing');
    expect(await screen.findByLabelText('Email address')).toBeTruthy();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
    await expectNoSeriousAxeViolations();
  });

  it("shows the server's answer when the sign-in is refused", async () => {
    const onSignedIn = vi.fn();
    stubApi(signedOut, localMethod, ({ url }) =>
      url === '/auth/local/login'
        ? apiError(401, 'The email address or password is not right.')
        : undefined,
    );
    renderSignedOut(onSignedIn);
    fireEvent.change(await screen.findByLabelText('Email address'), {
      target: { value: 'made-up-user' },
    });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'made-up-wrong-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The email address or password is not right.',
    );
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('asks for a new password on a first sign-in, then signs in', async () => {
    const onSignedIn = vi.fn();
    const sent: unknown[] = [];
    const fetchMock = stubApi(signedOut, localMethod, ({ url, body }) => {
      if (url !== '/auth/local/login') return undefined;
      const request = bodyOf(body) as { setup?: object };
      sent.push(request);
      return Response.json(
        request.setup === undefined
          ? { result: 'password-change-required', profileRequired: false }
          : { result: 'signed-in' },
      );
    });
    renderSignedOut(onSignedIn);
    fireEvent.change(await screen.findByLabelText('Email address'), {
      target: { value: 'made-up.viewer@example.com' },
    });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'made-up-first-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const fresh = await screen.findByLabelText('New password');
    await waitFor(() => {
      expect(document.activeElement).toBe(fresh);
    });
    fireEvent.change(fresh, { target: { value: 'made-up-own-passphrase' } });
    fireEvent.change(screen.getByLabelText('Type it again'), {
      target: { value: 'made-up-other-passphrase' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe("The new passwords don't match.");

    fireEvent.change(screen.getByLabelText('Type it again'), {
      target: { value: 'made-up-own-passphrase' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign in' }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledOnce();
    });
    expect(sent).toEqual([
      { email: 'made-up.viewer@example.com', password: 'made-up-first-password' },
      {
        email: 'made-up.viewer@example.com',
        password: 'made-up-first-password',
        setup: { newPassword: 'made-up-own-passphrase' },
      },
    ]);
    expect(requests(fetchMock).filter((each) => each.startsWith('POST'))).toEqual([
      'POST /auth/local/login',
      'POST /auth/local/login',
    ]);
  });
});

describe('the very first sign-in', () => {
  it('takes the initial password alone, then a full name, an email address and a new password', async () => {
    const onSignedIn = vi.fn();
    const sent: unknown[] = [];
    stubApi(signedOut, firstTime, ({ url, body }) => {
      if (url !== '/auth/local/login') return undefined;
      const request = bodyOf(body) as { setup?: object };
      sent.push(request);
      return Response.json(
        request.setup === undefined
          ? { result: 'password-change-required', profileRequired: true }
          : { result: 'signed-in' },
      );
    });
    renderSignedOut(onSignedIn);
    const initial = await screen.findByLabelText('Initial admin password');
    expect(screen.queryByLabelText('Email address')).toBeNull();
    fireEvent.change(initial, {
      target: { value: 'made-up-first-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const fullName = await screen.findByLabelText('Full name');
    const email = screen.getByLabelText('Email address');
    await waitFor(() => {
      expect(document.activeElement).toBe(fullName);
    });
    await expectNoSeriousAxeViolations();
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'made-up-own-passphrase' },
    });
    fireEvent.change(screen.getByLabelText('Type it again'), {
      target: { value: 'made-up-own-passphrase' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Enter your full name.');
    fireEvent.change(fullName, { target: { value: 'Made-up Admin' } });
    for (const value of ['', 'not-an-address']) {
      fireEvent.change(email, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Save and sign in' }));
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a valid email address.');
    }
    expect(sent).toHaveLength(1);

    fireEvent.change(email, { target: { value: 'made-up.admin@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and sign in' }));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledOnce();
    });
    expect(sent[1]).toEqual({
      password: 'made-up-first-password',
      setup: {
        newPassword: 'made-up-own-passphrase',
        name: 'Made-up Admin',
        email: 'made-up.admin@example.com',
      },
    });
  });
});

describe('Admin → Users & SSO: local users', () => {
  const usersApi =
    (onCreate?: (body: unknown) => void): Handler =>
    ({ url, method, body }) => {
      if (url === '/api/users' && method === 'GET') return Response.json({ users: madeUpUsers });
      if (url === '/api/sso') return Response.json(ssoOff);
      if (url === '/api/users' && method === 'POST') {
        onCreate?.(bodyOf(body));
        return Response.json(
          { user: madeUpUsers[1], password: 'made-up-random-one' },
          { status: 201 },
        );
      }
      if (url === `/api/users/${madeUpUsers[1]?.id ?? ''}/password` && method === 'POST') {
        return Response.json({ password: 'made-up-random-two' });
      }
      return undefined;
    };

  it('lists the users, with their roles and whether they can sign in', async () => {
    stubApi(localAdmin, usersApi());
    renderAt('/admin/users');
    const table = await screen.findByRole('table', { name: 'Local users' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]?.textContent).toContain('Made-up Admin');
    expect(rows[1]?.textContent).toContain('Admin, Viewer');
    expect(rows[1]?.textContent).toContain('Active');
    expect(rows[2]?.textContent).toContain("Can't sign in");
    expect(screen.getByRole('link', { name: 'Users & SSO' }).getAttribute('href')).toBe(
      '/admin/users',
    );
    await expectNoSeriousAxeViolations();
  });

  it('adds a user, and shows the random first password once', async () => {
    const created = vi.fn();
    stubApi(localAdmin, usersApi(created));
    renderAt('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add user' });
    fireEvent.change(within(dialog).getByLabelText(/^Full name/), {
      target: { value: 'Made-up Viewer' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Email address/), {
      target: { value: 'made-up.viewer@example.com' },
    });
    // Viewer alone to start with; at least one role stays chosen.
    const rolesGroup = within(dialog).getByRole('group', { name: /^Roles/ });
    expect(ticked(dialog)).toEqual(['Viewer']);
    expect(rolesGroup.textContent).toContain(
      'Each role opens its own space only. Tick several to give access to more than one.',
    );
    expect(rolesGroup.textContent).toContain('Opens Admin: manages models, users and settings');
    const viewer = within(rolesGroup).getByRole<HTMLInputElement>('checkbox', { name: 'Viewer' });
    expect(viewer.checked).toBe(true);
    fireEvent.click(viewer);
    expect(ticked(dialog)).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Choose at least one role.',
    );
    expect(created).not.toHaveBeenCalled();
    fireEvent.click(viewer);
    fireEvent.click(within(rolesGroup).getByRole('checkbox', { name: 'Modeller' }));
    await expectNoSeriousAxeViolations();
    // Nobody types a password for someone else.
    expect(within(dialog).queryByLabelText(/password/i)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    await waitFor(() => {
      expect(created).toHaveBeenCalledWith({
        name: 'Made-up Viewer',
        email: 'made-up.viewer@example.com',
        roles: ['Modeller', 'Viewer'],
      });
    });
    const shown = await screen.findByRole('dialog', { name: 'First password for Made-up Viewer' });
    const field = within(shown).getByLabelText<HTMLInputElement>('First password');
    expect(field.value).toBe('made-up-random-one');
    expect(shown.textContent).toContain('made-up.viewer@example.com');
    await expectNoSeriousAxeViolations();

    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    fireEvent.click(within(shown).getByRole('button', { name: 'Copy' }));
    expect(await within(shown).findByText('Password copied')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith('made-up-random-one');

    fireEvent.click(within(shown).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.body.innerHTML).not.toContain('made-up-random-one');
  });

  it.each([
    ['Made-up Admin', ['Admin', 'Viewer']],
    ['Made-up Viewer', ['Viewer']],
  ])('opens %s with exactly the stored roles ticked', async (name, stored) => {
    stubApi(localAdmin, usersApi());
    renderAt('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }));
    expect(ticked(await screen.findByRole('dialog'))).toEqual(stored);
  });

  it('opens an Admin-only and a Modeller-only user without Viewer ticked', async () => {
    const [first, second] = madeUpUsers;
    stubApi(localAdmin, ({ url }) => {
      if (url === '/api/sso') return Response.json(ssoOff);
      if (url !== '/api/users') return undefined;
      return Response.json({
        users: [
          { ...first, roles: ['Admin'] },
          { ...second, roles: ['Modeller'] },
        ],
      });
    });
    renderAt('/admin/users');
    for (const [name, role] of [
      ['Made-up Admin', 'Admin'],
      ['Made-up Viewer', 'Modeller'],
    ] as const) {
      fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }));
      const dialog = await screen.findByRole('dialog');
      expect(ticked(dialog)).toEqual([role]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
    }
  });

  it('can disable a user from before email sign-in without giving an address', async () => {
    const older = { ...madeUpUsers[1], email: null, signInName: 'made-up-old', disabled: false };
    const saved = vi.fn();
    stubApi(localAdmin, ({ url, method, body }) => {
      if (url === '/api/users') return Response.json({ users: [older] });
      if (url === '/api/sso') return Response.json(ssoOff);
      if (method !== 'PATCH') return undefined;
      saved(bodyOf(body));
      return Response.json({ user: { ...older, disabled: true } });
    });
    renderAt('/admin/users');
    expect((await screen.findByRole('table')).textContent).toContain('signs in as made-up-old');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Made-up Viewer' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText('Can sign in'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(saved).toHaveBeenCalledWith({
        name: 'Made-up Viewer',
        roles: ['Viewer'],
        disabled: true,
      });
    });
  });

  it('gives a new random first password after a confirmation', async () => {
    const fetchMock = stubApi(localAdmin, usersApi());
    renderAt('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'New password for Made-up Viewer' }));
    const confirm = await screen.findByRole('dialog', { name: 'New password for Made-up Viewer?' });
    expect(requests(fetchMock).some((each) => each.startsWith('POST'))).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Set new password' }));
    const shown = await screen.findByRole('dialog', { name: 'First password for Made-up Viewer' });
    expect(within(shown).getByLabelText<HTMLInputElement>('First password').value).toBe(
      'made-up-random-two',
    );
  });
});

describe('changing one’s own password', () => {
  async function openAccountMenu() {
    fireEvent.click(await screen.findByRole('button', { name: /account menu$/ }));
  }

  it('is in the account menu for local users only', async () => {
    stubApi(admin, ({ url }) =>
      url === '/api/models' ? Response.json({ models: [] }) : undefined,
    );
    renderAt('/viewing');
    await openAccountMenu();
    expect(screen.queryByRole('button', { name: 'Change password' })).toBeNull();
  });

  it('sends the current and the new password', async () => {
    const sent = vi.fn();
    stubApi(localAdmin, ({ url, method, body }) => {
      if (url === '/api/models') return Response.json({ models: [] });
      if (url === '/api/me/password' && method === 'POST') {
        sent(bodyOf(body));
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    renderAt('/viewing');
    await openAccountMenu();
    fireEvent.click(await screen.findByRole('button', { name: 'Change password' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change password' });
    fireEvent.change(within(dialog).getByLabelText('Current password'), {
      target: { value: 'made-up-old-passphrase' },
    });
    fireEvent.change(within(dialog).getByLabelText('New password'), {
      target: { value: 'made-up-new-passphrase' },
    });
    fireEvent.change(within(dialog).getByLabelText('Type it again'), {
      target: { value: 'made-up-new-passphrase' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change password' }));
    expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeTruthy();
    expect(sent).toHaveBeenCalledWith({
      currentPassword: 'made-up-old-passphrase',
      newPassword: 'made-up-new-passphrase',
    });
  });
});
