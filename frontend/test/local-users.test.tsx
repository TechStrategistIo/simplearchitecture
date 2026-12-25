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
      return Response.json(
        request.newPassword === undefined
          ? { result: 'password-change-required', emailRequired: false }
          : { result: 'signed-in' },
      );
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

describe('the first sign-in of an Admin without an email address', () => {
  it('asks for a valid one with the new password, and sends both', async () => {
    const onSignedIn = vi.fn();
    const sent: unknown[] = [];
    stubApi(signedOut, localMethod, ({ url, body }) => {
      if (url !== '/auth/local/login') return undefined;
      const request = bodyOf(body) as { newPassword?: string };
      sent.push(request);
      return Response.json(
        request.newPassword === undefined
          ? { result: 'password-change-required', emailRequired: true }
          : { result: 'signed-in' },
      );
    });
    renderSignedOut(onSignedIn);
    fireEvent.change(await screen.findByLabelText('User name'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'made-up-first-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const email = await screen.findByLabelText('Email address');
    await waitFor(() => {
      expect(document.activeElement).toBe(email);
    });
    await expectNoSeriousAxeViolations();
    fireEvent.change(screen.getByLabelText('New password'), {
      target: { value: 'made-up-own-passphrase' },
    });
    fireEvent.change(screen.getByLabelText('Type it again'), {
      target: { value: 'made-up-own-passphrase' },
    });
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
      userName: 'admin',
      password: 'made-up-first-password',
      newPassword: 'made-up-own-passphrase',
      email: 'made-up.admin@example.com',
    });
  });
});

describe('Admin → Users', () => {
  const usersApi =
    (onCreate?: (body: unknown) => void): Handler =>
    ({ url, method, body }) => {
      if (url === '/api/users' && method === 'GET') return Response.json({ users: madeUpUsers });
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

  it('adds a user, and shows the random first password once', async () => {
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
    // Nobody types a password for someone else.
    expect(within(dialog).queryByLabelText(/password/i)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    await waitFor(() => {
      expect(created).toHaveBeenCalledWith({
        name: 'Made-up Viewer',
        userName: 'made-up.viewer@example.com',
        email: null,
        role: 'Modeller',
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
