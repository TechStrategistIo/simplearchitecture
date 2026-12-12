import type { LocalUser, MeResponse } from '@simplearchitecture/shared';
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
  url === '/api/sign-in-method' ? Response.json({ method: 'local' }) : undefined;
const signedOut = () => apiError(401, 'Unauthorized');

const madeUpUsers: LocalUser[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    userName: 'admin',
    name: 'Administrator',
    email: null,
    role: 'Admin',
    disabled: false,
    mustChangePassword: false,
    lockedUntil: null,
    createdAt: '2026-12-01T09:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    userName: 'made-up.viewer@example.com',
    name: 'Made-up Viewer',
    email: 'made-up.viewer@example.com',
    role: 'Viewer',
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

describe('signing in with local users', () => {
  it('shows a user name and password form instead of the Sign in link', async () => {
    stubApi(signedOut, localMethod);
    renderAt('/viewing');
    expect(await screen.findByLabelText('User name')).toBeTruthy();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
    await expectNoSeriousAxeViolations();
  });

  it("shows the server's answer when the sign-in is refused", async () => {
    const onSignedIn = vi.fn();
    stubApi(signedOut, localMethod, ({ url }) =>
      url === '/auth/local/login'
        ? apiError(401, 'The user name or password is not right.')
        : undefined,
    );
    renderSignedOut(onSignedIn);
    fireEvent.change(await screen.findByLabelText('User name'), {
      target: { value: 'made-up-user' },
    });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'made-up-wrong-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The user name or password is not right.',
    );
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('asks for a new password on a first sign-in, then signs in', async () => {
    const onSignedIn = vi.fn();
    const sent: unknown[] = [];
    const fetchMock = stubApi(signedOut, localMethod, ({ url, body }) => {
      if (url !== '/auth/local/login') return undefined;
      const request = bodyOf(body) as { newPassword?: string };
      sent.push(request);
      return Response.json({
        result: request.newPassword === undefined ? 'password-change-required' : 'signed-in',
      });
    });
    renderSignedOut(onSignedIn);
    fireEvent.change(await screen.findByLabelText('User name'), { target: { value: 'admin' } });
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
      { userName: 'admin', password: 'made-up-first-password' },
      {
        userName: 'admin',
        password: 'made-up-first-password',
        newPassword: 'made-up-own-passphrase',
      },
    ]);
    expect(requests(fetchMock).filter((each) => each.startsWith('POST'))).toEqual([
      'POST /auth/local/login',
      'POST /auth/local/login',
    ]);
  });
});

describe('Admin → Users', () => {
  const usersApi =
    (onCreate?: (body: unknown) => void): Handler =>
    ({ url, method, body }) => {
      if (url === '/api/users' && method === 'GET') return Response.json({ users: madeUpUsers });
      if (url === '/api/users' && method === 'POST') {
        onCreate?.(bodyOf(body));
        return Response.json({ user: madeUpUsers[1] }, { status: 201 });
      }
      return undefined;
    };

  it('lists the users, with their role and whether they can sign in', async () => {
    stubApi(localAdmin, usersApi());
    renderAt('/admin/users');
    const table = await screen.findByRole('table', { name: 'Users' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]?.textContent).toContain('Administrator');
    expect(rows[1]?.textContent).toContain('Active');
    expect(rows[2]?.textContent).toContain("Can't sign in");
    expect(screen.getByRole('link', { name: 'Users' }).getAttribute('href')).toBe('/admin/users');
    await expectNoSeriousAxeViolations();
  });

  it('adds a user with a first password', async () => {
    const created = vi.fn();
    stubApi(localAdmin, usersApi(created));
    renderAt('/admin/users');
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add user' });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), {
      target: { value: 'Made-up Viewer' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^User name/), {
      target: { value: 'made-up.viewer@example.com' },
    });
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'Modeller' } });
    fireEvent.change(within(dialog).getByLabelText(/^First password/), {
      target: { value: 'short' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'at least 12 characters',
    );
    expect(created).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText(/^First password/), {
      target: { value: 'made-up-starter-password' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    await waitFor(() => {
      expect(created).toHaveBeenCalledWith({
        name: 'Made-up Viewer',
        userName: 'made-up.viewer@example.com',
        email: null,
        role: 'Modeller',
        password: 'made-up-starter-password',
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('is not there with a provider: users are managed at the provider', async () => {
    stubApi(admin);
    renderAt('/admin/users');
    expect(await screen.findByRole('heading', { name: /not found/i })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Users' })).toBeNull();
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
