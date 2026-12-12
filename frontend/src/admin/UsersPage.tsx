import {
  maxDisplayNameLength,
  maxUserNameLength,
  minPasswordLength,
  passwordProblem,
  roles,
  type LocalUser,
  type Role,
} from '@simplearchitecture/shared';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SyntheticEvent,
  type RefObject,
} from 'react';
import {
  ApiRequestError,
  createLocalUser,
  listLocalUsers,
  removeLocalUser,
  resetLocalUserPassword,
  updateLocalUser,
} from '../api';
import { ConfirmDialog } from '../agents/ConfirmDialog';
import { usePageTitle } from '../branding';
import { Icon } from '../icons';
import { Modal } from '../modelling/dialogs';
import { AdminNav } from './AdminNav';

/**
 * Admin → Users, with local users only (OIDC_ENABLED=false): who can sign in, with which role. An
 * Admin adds a user with a first password, which the user changes at their first sign-in; changes
 * their name, email, role or whether they can sign in; sets a new first password; or removes them.
 * The server keeps at least one enabled Admin.
 */

type Load = { status: 'loading' } | { status: 'ready'; users: LocalUser[] } | { status: 'error' };

type Open =
  | { kind: 'add' }
  | { kind: 'edit'; user: LocalUser }
  | { kind: 'password'; user: LocalUser }
  | { kind: 'remove'; user: LocalUser };

/** What each role lets the user do. Roles add up: an Admin can also do all a Modeller can. */
const roleWords: Record<Role, string> = {
  Admin: 'Manages models, users and settings, edits elements and reads',
  Modeller: 'Edits elements and reads',
  Viewer: 'Reads',
};

function message(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError && error.status !== 0 && error.status < 500
    ? error.message
    : fallback;
}

function statusOf(user: LocalUser): string {
  if (user.disabled) return "Can't sign in";
  if (user.lockedUntil !== null) {
    const until = new Date(user.lockedUntil).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    return `Locked until ${until}`;
  }
  if (user.mustChangePassword) return 'Sets a password at next sign-in';
  return 'Active';
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  readOnly,
  inputRef,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  readOnly: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>
        {label} <span className="req">Required</span>
      </label>
      <input
        ref={inputRef}
        id={id}
        type="password"
        autoComplete="new-password"
        aria-required="true"
        aria-describedby={`${id}-hint`}
        value={value}
        readOnly={readOnly}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      <p className="hint" id={`${id}-hint`}>
        At least {minPasswordLength} characters. Give it to the user in person or by phone; they
        choose their own at their first sign-in.
      </p>
    </div>
  );
}

function UserDialog({
  user,
  onCancel,
  onSaved,
}: {
  /** Undefined: a new user. */
  user?: LocalUser;
  onCancel: () => void;
  onSaved: (user: LocalUser) => void;
}) {
  const editing = user !== undefined;
  const [name, setName] = useState(user?.name ?? '');
  const [userName, setUserName] = useState(user?.userName ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [role, setRole] = useState<Role>(user?.role ?? 'Viewer');
  const [enabled, setEnabled] = useState(!(user?.disabled ?? false));
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);

  const save = (event: SyntheticEvent) => {
    event.preventDefault();
    if (saving) return;
    if (name.trim() === '' || (!editing && userName.trim() === '')) {
      setError('Enter a name and a user name.');
      return;
    }
    if (!editing) {
      const problem = passwordProblem(password, userName);
      if (problem !== undefined) {
        setError(problem);
        return;
      }
    }
    setSaving(true);
    setError(null);
    const call = editing
      ? updateLocalUser(user.id, {
          name,
          email: email.trim() === '' ? null : email,
          role,
          disabled: !enabled,
        })
      : createLocalUser({
          name,
          userName,
          email: email.trim() === '' ? null : email,
          role,
          password,
        });
    call.then(onSaved).catch((failure: unknown) => {
      setError(message(failure, "Couldn't save. Try again."));
      setSaving(false);
    });
  };

  return (
    <Modal
      id="user"
      className="property-dialog user-dialog"
      onCancel={onCancel}
      busy={saving}
      initialFocus={first}
      describedBy="user-text"
    >
      <form className="d-form" noValidate aria-busy={saving || undefined} onSubmit={save}>
        <div className="property-dialog-body">
          <h2 id="user-title">{editing ? `Edit ${user.name}` : 'Add user'}</h2>
          <p id="user-text">
            {editing
              ? 'A new role, or turning sign-in off, signs the user out at once.'
              : 'The user signs in with the user name and this first password, then chooses their own.'}
          </p>
          {error !== null && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          <div className="field">
            <label htmlFor="user-name">
              Name <span className="req">Required</span>
            </label>
            <input
              ref={first}
              id="user-name"
              autoComplete="off"
              aria-required="true"
              maxLength={maxDisplayNameLength}
              value={name}
              readOnly={saving}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="user-user-name">
              User name {!editing && <span className="req">Required</span>}
            </label>
            <input
              id="user-user-name"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-required={!editing}
              aria-describedby="user-user-name-hint"
              maxLength={maxUserNameLength}
              value={userName}
              readOnly={saving || editing}
              onChange={(event) => {
                setUserName(event.target.value);
              }}
            />
            <p className="hint" id="user-user-name-hint">
              {editing
                ? "What they sign in with. It can't change."
                : 'What they sign in with, e.g. their email address. Letters, digits and . _ @ + -'}
            </p>
          </div>
          <div className="field">
            <label htmlFor="user-email">Email</label>
            <input
              id="user-email"
              type="email"
              autoComplete="off"
              value={email}
              readOnly={saving}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="user-role">Role</label>
            <select
              id="user-role"
              aria-describedby="user-role-hint"
              value={role}
              disabled={saving}
              onChange={(event) => {
                setRole(event.target.value as Role);
              }}
            >
              {roles.map((each) => (
                <option key={each} value={each}>
                  {each}
                </option>
              ))}
            </select>
            <p className="hint" id="user-role-hint">
              {roleWords[role]}.
            </p>
          </div>
          {editing ? (
            <div className="field">
              <label className="radio-row" htmlFor="user-enabled">
                <input
                  id="user-enabled"
                  type="checkbox"
                  checked={enabled}
                  disabled={saving}
                  onChange={(event) => {
                    setEnabled(event.target.checked);
                  }}
                />
                Can sign in
              </label>
            </div>
          ) : (
            <PasswordField
              id="user-password"
              label="First password"
              value={password}
              onChange={setPassword}
              readOnly={saving}
            />
          )}
        </div>
        <div className="row">
          <button
            className="btn"
            type="button"
            aria-disabled={saving || undefined}
            onClick={() => {
              if (!saving) onCancel();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="btn primary" aria-disabled={saving || undefined}>
            {editing ? (saving ? 'Saving…' : 'Save') : saving ? 'Adding…' : 'Add user'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordDialog({
  user,
  onCancel,
  onDone,
}: {
  user: LocalUser;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);

  const save = (event: SyntheticEvent) => {
    event.preventDefault();
    if (saving) return;
    const problem = passwordProblem(password, user.userName);
    if (problem !== undefined) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    resetLocalUserPassword(user.id, { password })
      .then(onDone)
      .catch((failure: unknown) => {
        setError(message(failure, "Couldn't set the password. Try again."));
        setSaving(false);
      });
  };

  return (
    <Modal
      id="reset"
      className="property-dialog"
      onCancel={onCancel}
      busy={saving}
      initialFocus={first}
      describedBy="reset-text"
    >
      <form className="d-form" noValidate aria-busy={saving || undefined} onSubmit={save}>
        <div className="property-dialog-body">
          <h2 id="reset-title">New password for {user.name}</h2>
          <p id="reset-text">
            Signs {user.name} out and unlocks the account. They choose their own password at their
            next sign-in.
          </p>
          {error !== null && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          <PasswordField
            id="reset-password"
            label="First password"
            value={password}
            onChange={setPassword}
            readOnly={saving}
            inputRef={first}
          />
        </div>
        <div className="row">
          <button
            className="btn"
            type="button"
            aria-disabled={saving || undefined}
            onClick={() => {
              if (!saving) onCancel();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="btn primary" aria-disabled={saving || undefined}>
            {saving ? 'Setting…' : 'Set password'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function UsersPage() {
  usePageTitle('Users – Admin');
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [open, setOpen] = useState<Open | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);

  const reload = useCallback((signal?: AbortSignal) => {
    listLocalUsers(signal)
      .then((users) => {
        setLoad({ status: 'ready', users });
      })
      .catch(() => {
        if (!signal?.aborted) setLoad({ status: 'error' });
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    reload(controller.signal);
    return () => {
      controller.abort();
    };
  }, [reload]);

  const users = load.status === 'ready' ? load.users : [];

  const done = (text: string) => {
    setOpen(null);
    setStatus(text);
    heading.current?.focus();
    reload();
  };

  const remove = (user: LocalUser) => {
    setRemoving(true);
    setRemoveError(null);
    removeLocalUser(user.id)
      .then(() => {
        done(`${user.name} is removed.`);
      })
      .catch((failure: unknown) => {
        setRemoveError(message(failure, "Couldn't remove the user. Try again."));
      })
      .finally(() => {
        setRemoving(false);
      });
  };

  return (
    <main id="content" tabIndex={-1} className="page-scroll">
      <div className="page users-page">
        <AdminNav />
        <div className="page-head">
          <div>
            <h1 ref={heading} tabIndex={-1}>
              Users
            </h1>
            <p>Who can sign in, and with which role.</p>
          </div>
          <button
            className="btn primary"
            type="button"
            onClick={() => {
              setOpen({ kind: 'add' });
            }}
          >
            <Icon name="plus" size="sm" />
            Add user
          </button>
        </div>

        <p className="vh" role="status">
          {status}
        </p>

        {load.status === 'loading' && (
          <p className="app-message" role="status">
            Loading…
          </p>
        )}

        {load.status === 'error' && (
          <div className="table-card load-error" role="alert">
            <Icon name="alert" />
            <p>
              <b>Couldn&apos;t load the users.</b>
            </p>
            <button
              className="btn"
              type="button"
              onClick={() => {
                reload();
              }}
            >
              Try again
            </button>
          </div>
        )}

        {users.length > 0 && (
          <div className="table-card">
            <table className="models-table users-table">
              <caption className="vh">Users</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">User name</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="vh">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className={user.disabled ? 'is-disabled' : undefined}>
                    <td className="name-cell">
                      <span className="cut" title={user.name}>
                        <bdi>{user.name}</bdi>
                      </span>
                      {user.email !== null && <small className="muted">{user.email}</small>}
                    </td>
                    <td>
                      <code className="muted">{user.userName}</code>
                    </td>
                    <td>{user.role}</td>
                    <td>{statusOf(user)}</td>
                    <td className="act">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Edit ${user.name}`}
                        title={`Edit ${user.name}`}
                        onClick={() => {
                          setOpen({ kind: 'edit', user });
                        }}
                      >
                        <Icon name="pencil" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`New password for ${user.name}`}
                        title={`New password for ${user.name}`}
                        onClick={() => {
                          setOpen({ kind: 'password', user });
                        }}
                      >
                        <Icon name="lock" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger-hover"
                        aria-label={`Remove ${user.name}`}
                        title={`Remove ${user.name}`}
                        onClick={() => {
                          setRemoveError(null);
                          setOpen({ kind: 'remove', user });
                        }}
                      >
                        <Icon name="trash" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {open?.kind === 'add' && (
          <UserDialog
            onCancel={() => {
              setOpen(null);
            }}
            onSaved={(user) => {
              done(`${user.name} is added.`);
            }}
          />
        )}
        {open?.kind === 'edit' && (
          <UserDialog
            user={open.user}
            onCancel={() => {
              setOpen(null);
            }}
            onSaved={(user) => {
              done(`${user.name} is saved.`);
            }}
          />
        )}
        {open?.kind === 'password' && (
          <PasswordDialog
            user={open.user}
            onCancel={() => {
              setOpen(null);
            }}
            onDone={() => {
              done(`${open.user.name} has a new password.`);
            }}
          />
        )}
        {open?.kind === 'remove' && (
          <ConfirmDialog
            title={`Remove ${open.user.name}?`}
            description="They are signed out and can't sign in again. Models and changes keep the name they were made under."
            confirmLabel="Remove user"
            busyLabel="Removing…"
            busy={removing}
            error={removeError}
            onCancel={() => {
              setOpen(null);
            }}
            onConfirm={() => {
              remove(open.user);
            }}
          />
        )}
      </div>
    </main>
  );
}
