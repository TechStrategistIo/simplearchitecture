import {
  maxDisplayNameLength,
  roles,
  type LocalUser,
  type Role,
  type SsoSettings,
} from '@simplearchitecture/shared';
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { useSearchParams } from 'react-router';
import {
  ApiRequestError,
  createLocalUser,
  getSsoSettings,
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
import { SsoCard, ssoOutcomeOf } from './SsoCard';

/**
 * Admin → Users & SSO: how people sign in. SSO at the top (see SsoCard), and the local users, who
 * sign in by email address while SSO is off. An Admin adds a user and gets a random first password
 * to pass on, which the user changes at their first sign-in; changes their name, email, roles or
 * whether they can sign in; gives a new first password; or removes them. While SSO is on, or being
 * set up, the local users are shown but can't be changed. The server keeps at least one enabled
 * Admin.
 */

type Load =
  | { status: 'loading' }
  | { status: 'ready'; users: LocalUser[]; sso: SsoSettings }
  | { status: 'error' };

type Open =
  | { kind: 'add' }
  | { kind: 'edit'; user: LocalUser }
  | { kind: 'reset'; user: LocalUser }
  | { kind: 'first-password'; user: LocalUser; password: string }
  | { kind: 'remove'; user: LocalUser };

/** The space each role opens, and what the user does there. */
const roleWords: Record<Role, string> = {
  Admin: 'Opens Admin: manages models, users and settings',
  Modeller: 'Opens Modelling: changes elements, relationships and views',
  Viewer: 'Opens Viewing: reads models and views',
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

function UserDialog({
  user,
  onCancel,
  onSaved,
}: {
  /** Undefined: a new user. */
  user?: LocalUser;
  onCancel: () => void;
  /** `password`: a new user's first one. */
  onSaved: (user: LocalUser, password?: string) => void;
}) {
  const editing = user !== undefined;
  // From before email sign-in. Other changes, such as turning sign-in off, don't wait for one.
  const withoutEmail = user?.email === null;
  const [name, setName] = useState(user?.name ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [chosen, setChosen] = useState<Role[]>(user?.roles ?? ['Viewer']);
  const [enabled, setEnabled] = useState(!(user?.disabled ?? false));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);

  const save = (event: SyntheticEvent) => {
    event.preventDefault();
    if (saving) return;
    if (name.trim() === '' || (email.trim() === '' && !withoutEmail)) {
      setError('Enter a full name and an email address.');
      return;
    }
    if (chosen.length === 0) {
      setError('Choose at least one role.');
      return;
    }
    setSaving(true);
    setError(null);
    const call = editing
      ? updateLocalUser(user.id, {
          name,
          ...(email.trim() === '' ? {} : { email }),
          roles: chosen,
          disabled: !enabled,
        }).then((saved) => {
          onSaved(saved);
        })
      : createLocalUser({
          name,
          email,
          roles: chosen,
        }).then((added) => {
          onSaved(added.user, added.password);
        });
    call.catch((failure: unknown) => {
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
              ? 'Changing the roles, or turning sign-in off, signs the user out at once.'
              : 'You get a random first password to pass on. The user chooses their own at their first sign-in.'}
          </p>
          {error !== null && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          <div className="field">
            <label htmlFor="user-name">
              Full name <span className="req">Required</span>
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
            <label htmlFor="user-email">
              Email address <span className="req">Required</span>
            </label>
            <input
              id="user-email"
              type="email"
              autoComplete="off"
              aria-required="true"
              aria-describedby="user-email-hint"
              value={email}
              readOnly={saving}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
            <p className="hint" id="user-email-hint">
              {withoutEmail
                ? `None yet: they sign in as ${user.signInName}, which keeps working.`
                : 'What they sign in with.'}
            </p>
          </div>
          <fieldset className="field role-choice" aria-describedby="user-roles-hint">
            <legend>
              Roles <span className="req">Required</span>
            </legend>
            {roles.map((each) => (
              <label key={each} className="radio-row">
                <input
                  type="checkbox"
                  aria-label={each}
                  aria-describedby={`user-role-${each}`}
                  checked={chosen.includes(each)}
                  disabled={saving}
                  onChange={(event) => {
                    const { checked } = event.target;
                    setChosen((now) =>
                      roles.filter((role) => (role === each ? checked : now.includes(role))),
                    );
                  }}
                />
                {each}
                <span className="muted" id={`user-role-${each}`}>
                  {roleWords[each]}
                </span>
              </label>
            ))}
            <p className="hint" id="user-roles-hint">
              Each role opens its own space only. Tick several to give access to more than one.
            </p>
          </fieldset>
          {editing && (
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

/**
 * The first password the server made, shown this once: the Admin passes it on, and the user chooses
 * their own at their next sign-in.
 */
function FirstPasswordDialog({
  user,
  password,
  onClose,
}: {
  user: LocalUser;
  password: string;
  onClose: () => void;
}) {
  const [status, setStatus] = useState('');
  const field = useRef<HTMLInputElement>(null);
  return (
    <Modal
      id="first-password"
      className="property-dialog"
      onCancel={onClose}
      busy={false}
      initialFocus={field}
      describedBy="first-password-text"
    >
      <div className="d-form">
        <div className="property-dialog-body">
          <h2 id="first-password-title">First password for {user.name}</h2>
          <p id="first-password-text">
            Give it to them in person or by phone. They sign in as <b>{user.signInName}</b> and then
            choose their own. It isn&apos;t shown again.
          </p>
          <div className="address-row">
            <input
              ref={field}
              className="address-field"
              type="text"
              readOnly
              autoComplete="off"
              spellCheck={false}
              value={password}
              aria-label="First password"
              onFocus={(event) => {
                event.currentTarget.select();
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(password).then(
                  () => {
                    setStatus('Password copied');
                  },
                  () => {
                    setStatus("Couldn't copy. Select the password and copy it.");
                  },
                );
              }}
            >
              <Icon name="copy" size="sm" />
              Copy
            </button>
          </div>
          <p className="hint" role="status">
            {status}
          </p>
        </div>
        <div className="row">
          <button className="btn primary" type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function UsersPage() {
  usePageTitle('Users & SSO – Admin');
  const [search, setSearch] = useSearchParams();
  // How a test sign-in ended. Kept here and taken out of the address, so a reload doesn't repeat it.
  const [outcome] = useState(() => ssoOutcomeOf(search.get('sso')));
  // The switch, once an Admin moves it or comes back from a test; until then what the server says.
  const [ssoSwitch, setSsoSwitch] = useState<boolean | null>(outcome === null ? null : true);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [open, setOpen] = useState<Open | null>(null);
  // The remove and new-password confirmations: one is open at a time.
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);

  const reload = useCallback((signal?: AbortSignal) => {
    Promise.all([listLocalUsers(signal), getSsoSettings(signal)])
      .then(([users, sso]) => {
        setLoad({ status: 'ready', users, sso });
      })
      .catch(() => {
        if (!signal?.aborted) setLoad({ status: 'error' });
      });
  }, []);

  /** Only the SSO part, in place: when it can't be read, the page stays as it is. */
  const reloadSso = () => {
    getSsoSettings()
      .then((sso) => {
        setLoad((now) => (now.status === 'ready' ? { ...now, sso } : now));
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    const controller = new AbortController();
    reload(controller.signal);
    return () => {
      controller.abort();
    };
  }, [reload]);

  useEffect(() => {
    if (search.has('sso')) {
      setSearch({}, { replace: true });
    }
  }, [search, setSearch]);

  const users = load.status === 'ready' ? load.users : [];
  const sso = load.status === 'ready' ? load.sso : null;
  // Recovery and the host's settings leave nothing to switch.
  const ssoOn =
    sso !== null &&
    (sso.managedBy === 'host' || sso.recovery ? sso.enabled : (ssoSwitch ?? sso.enabled));

  const done = (text: string) => {
    setOpen(null);
    setStatus(text);
    heading.current?.focus();
    reload();
  };

  const remove = (user: LocalUser) => {
    setConfirming(true);
    setConfirmError(null);
    removeLocalUser(user.id)
      .then(() => {
        done(`${user.name} is removed.`);
      })
      .catch((failure: unknown) => {
        setConfirmError(message(failure, "Couldn't remove the user. Try again."));
      })
      .finally(() => {
        setConfirming(false);
      });
  };

  const resetPassword = (user: LocalUser) => {
    setConfirming(true);
    setConfirmError(null);
    resetLocalUserPassword(user.id)
      .then((password) => {
        setOpen({ kind: 'first-password', user, password });
        reload();
      })
      .catch((failure: unknown) => {
        setConfirmError(message(failure, "Couldn't set a new password. Try again."));
      })
      .finally(() => {
        setConfirming(false);
      });
  };

  return (
    <main id="content" tabIndex={-1} className="page-scroll">
      <div className="page users-page">
        <AdminNav />
        <div className="page-head">
          <div>
            <h1 ref={heading} tabIndex={-1}>
              Users &amp; SSO
            </h1>
            <p>How people sign in: with SSO, or with local users.</p>
          </div>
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
              <b>Couldn&apos;t load the users and SSO.</b>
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

        {sso !== null && (
          <>
            <SsoCard
              sso={sso}
              outcome={outcome}
              on={ssoOn}
              onSwitch={setSsoSwitch}
              onReload={reloadSso}
            />
            <div className="page-head local-users-head">
              <div>
                <h2>Local users</h2>
                <p>
                  {!ssoOn
                    ? 'Who can sign in, and with which roles.'
                    : sso.enabled
                      ? "Off while SSO is on: local users can't sign in or be changed. They are kept for when SSO is turned off."
                      : "Can't be changed while you set up SSO. Turn the switch off to change them."}
                </p>
              </div>
              <button
                className="btn primary"
                type="button"
                disabled={ssoOn}
                onClick={() => {
                  setOpen({ kind: 'add' });
                }}
              >
                <Icon name="plus" size="sm" />
                Add user
              </button>
            </div>
          </>
        )}

        {users.length > 0 && (
          <div className="table-card">
            <table className="models-table users-table">
              <caption className="vh">Local users</caption>
              <thead>
                <tr>
                  <th scope="col">Full name</th>
                  <th scope="col">Email address</th>
                  <th scope="col">Roles</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="vh">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className={user.disabled || ssoOn ? 'is-disabled' : undefined}>
                    <td className="name-cell">
                      <span className="cut" title={user.name}>
                        <bdi>{user.name}</bdi>
                      </span>
                    </td>
                    <td>
                      {user.email ?? (
                        <>
                          <span className="muted">None, signs in as </span>
                          {user.signInName}
                        </>
                      )}
                    </td>
                    <td>{user.roles.join(', ')}</td>
                    <td>{statusOf(user)}</td>
                    <td className="act">
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={ssoOn}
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
                        disabled={ssoOn}
                        aria-label={`New password for ${user.name}`}
                        title={`New password for ${user.name}`}
                        onClick={() => {
                          setConfirmError(null);
                          setOpen({ kind: 'reset', user });
                        }}
                      >
                        <Icon name="lock" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn danger-hover"
                        disabled={ssoOn}
                        aria-label={`Remove ${user.name}`}
                        title={`Remove ${user.name}`}
                        onClick={() => {
                          setConfirmError(null);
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
            onSaved={(user, password) => {
              if (password === undefined) return;
              setOpen({ kind: 'first-password', user, password });
              setStatus(`${user.name} is added.`);
              reload();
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
        {open?.kind === 'reset' && (
          <ConfirmDialog
            title={`New password for ${open.user.name}?`}
            description="They are signed out and the account is unlocked. You get a new random first password to pass on, and they choose their own at their next sign-in."
            confirmLabel="Set new password"
            busyLabel="Setting…"
            busy={confirming}
            error={confirmError}
            onCancel={() => {
              setOpen(null);
            }}
            onConfirm={() => {
              resetPassword(open.user);
            }}
          />
        )}
        {open?.kind === 'first-password' && (
          <FirstPasswordDialog
            user={open.user}
            password={open.password}
            onClose={() => {
              setOpen(null);
              heading.current?.focus();
            }}
          />
        )}
        {open?.kind === 'remove' && (
          <ConfirmDialog
            title={`Remove ${open.user.name}?`}
            description="They are signed out and can't sign in again. Models and changes keep the name they were made under."
            confirmLabel="Remove user"
            busyLabel="Removing…"
            busy={confirming}
            error={confirmError}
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
