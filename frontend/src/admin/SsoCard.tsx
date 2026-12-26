import {
  roles,
  ssoTestOutcomes,
  type Role,
  type SsoProviderSettings,
  type SsoSettings,
  type SsoTestOutcome,
  type SsoUsableTest,
} from '@simplearchitecture/shared';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { ApiRequestError, startSsoTest, turnSsoOff, turnSsoOn } from '../api';
import { browser } from '../agents/browser';
import { Icon } from '../icons';
import { Modal } from '../modelling/dialogs';

/**
 * Admin → Users & SSO, the SSO part: a switch and the provider's settings. A test sign-in at the
 * provider changes nothing for anyone. Only when it gave the Admin role can SSO go on (or changed
 * settings be used), as a second step. SSO goes off only with a local Admin's password, so nobody is
 * locked out by either.
 */

const emptySettings: SsoProviderSettings = {
  issuer: '',
  clientId: '',
  rolesClaim: 'roles',
  roleValues: { Admin: 'Admin', Modeller: 'Modeller', Viewer: 'Viewer' },
};

/** How a test sign-in ended, from the address the provider's round trip came back to. */
export function ssoOutcomeOf(value: string | null): SsoTestOutcome | null {
  return ssoTestOutcomes.find((outcome) => outcome === value) ?? null;
}

const failures: Record<Exclude<SsoTestOutcome, 'tested'>, string> = {
  expired: 'The test sign-in took too long, or a newer one took its place. Test again.',
  client:
    'The provider refused the client ID or the client secret. Check both, enter the secret again and test again.',
  'sign-in':
    "The sign-in at the provider didn't finish. Check that the redirect address below is registered there, then test again. The log under Admin → Logs says more.",
  'not-admin':
    "You signed in, but the provider didn't give you the Admin role. Check that the ID token holds the roles claim, and that the value for Admin is one of yours.",
};

function message(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError && error.status !== 0 && error.status < 500
    ? error.message
    : fallback;
}

function sameSettings(a: SsoProviderSettings, b: SsoProviderSettings): boolean {
  return (
    a.issuer === b.issuer &&
    a.clientId === b.clientId &&
    a.rolesClaim === b.rolesClaim &&
    roles.every((role) => a.roleValues[role] === b.roleValues[role])
  );
}

/** Confirms putting the tested settings in use, and says who is signed out by it. */
function TurnOnDialog({
  test,
  enabled,
  onCancel,
  onRefused,
  onSaved,
}: {
  test: SsoUsableTest;
  /** SSO is on already: its settings change. */
  enabled: boolean;
  onCancel: () => void;
  /** The server doesn't take the test any more. */
  onRefused: (reason: string) => void;
  /** In use, and nobody was signed out. */
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const words = !enabled
    ? {
        title: 'Turn SSO on?',
        text: "Everyone is signed out, including you, and AI agents are disconnected. From then on, people sign in through the provider, and local users can't sign in.",
      }
    : test.signsOut
      ? {
          title: 'Save the new settings?',
          text: 'Everyone is signed out, including you, and AI agents are disconnected. From then on, people sign in with the new settings.',
        }
      : {
          title: 'Save the tested settings?',
          text: 'Nobody is signed out, and AI agents stay connected. The app uses the tested settings from now on.',
        };

  const confirm = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    turnSsoOn({ testId: test.id })
      .then((signedOut) => {
        // Signed out: the whole app loads again, and stays busy here until it does.
        if (signedOut) browser.leave('/admin/users');
        else onSaved();
      })
      .catch((failure: unknown) => {
        if (failure instanceof ApiRequestError && failure.status === 409) {
          onRefused(failure.message);
          return;
        }
        setError(
          message(
            failure,
            enabled ? "Couldn't save the settings. Try again." : "Couldn't turn SSO on. Try again.",
          ),
        );
        setBusy(false);
      });
  };

  return (
    <Modal
      id="sso-on"
      className="property-dialog"
      onCancel={onCancel}
      busy={busy}
      initialFocus={cancel}
      describedBy="sso-on-text"
    >
      <h2 id="sso-on-title">{words.title}</h2>
      <p id="sso-on-text">{words.text}</p>
      {error !== null && (
        <p className="alert" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button
          ref={cancel}
          className="btn"
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          Cancel
        </button>
        <button
          className="btn primary"
          type="button"
          aria-disabled={busy || undefined}
          onClick={confirm}
        >
          {enabled ? (busy ? 'Saving…' : 'Save') : busy ? 'Turning on…' : 'Turn on'}
        </button>
      </div>
    </Modal>
  );
}

/** Turning SSO off takes a local Admin's sign-in: proof that someone can sign in afterwards. */
function TurnOffDialog({ onCancel }: { onCancel: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (busy) return;
    if (email.trim() === '' || password === '') {
      setError('Enter the email address and password of a local Admin.');
      return;
    }
    setBusy(true);
    setError(null);
    turnSsoOff({ email, password })
      .then(() => {
        // Signed in as that local Admin now: the whole app loads again.
        browser.leave('/admin/users');
      })
      .catch((failure: unknown) => {
        setError(message(failure, "Couldn't turn SSO off. Try again."));
        setBusy(false);
      });
  };

  return (
    <Modal
      id="sso-off"
      className="property-dialog sso-off-dialog"
      onCancel={onCancel}
      busy={busy}
      initialFocus={first}
      describedBy="sso-off-text"
    >
      <form className="d-form" noValidate aria-busy={busy || undefined} onSubmit={submit}>
        <div className="property-dialog-body">
          <h2 id="sso-off-title">Turn SSO off?</h2>
          <p id="sso-off-text">
            Everyone is signed out, AI agents are disconnected, and people sign in with local users
            again. Sign in as a local Admin to confirm, so that someone can sign in afterwards.
          </p>
          {error !== null && (
            <p className="alert" role="alert">
              {error}
            </p>
          )}
          <div className="field">
            <label htmlFor="sso-off-email">Email address</label>
            <input
              ref={first}
              id="sso-off-email"
              inputMode="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={email}
              readOnly={busy}
              onChange={(event) => {
                setEmail(event.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="sso-off-password">Password</label>
            <input
              id="sso-off-password"
              type="password"
              autoComplete="current-password"
              value={password}
              readOnly={busy}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          </div>
        </div>
        <div className="row">
          <button
            className="btn"
            type="button"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="btn danger" aria-disabled={busy || undefined}>
            {busy ? 'Turning off…' : 'Turn SSO off'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  hint,
  type = 'text',
  required = true,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  type?: 'text' | 'password';
  required?: boolean;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>
        {label} {required && <span className="req">Required</span>}
      </label>
      <input
        id={id}
        type={type}
        autoComplete={type === 'password' ? 'new-password' : 'off'}
        autoCapitalize="none"
        spellCheck={false}
        aria-required={required || undefined}
        aria-describedby={hint === undefined ? undefined : `${id}-hint`}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      {hint !== undefined && (
        <p className="hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

export function SsoCard({
  sso,
  outcome,
  on,
  onSwitch,
  onReload,
}: {
  sso: SsoSettings;
  /** How the test sign-in that the browser just came back from ended. */
  outcome: SsoTestOutcome | null;
  /** The switch: on before SSO is, while an Admin fills in and tests the settings. */
  on: boolean;
  onSwitch: (on: boolean) => void;
  /** Reads `sso` again, after a change or a refusal. */
  onReload: () => void;
}) {
  const fixed = sso.managedBy === 'host' || sso.recovery;
  const failed = outcome !== null && outcome !== 'tested' ? failures[outcome] : null;
  // What was tried comes back after a test. While SSO is on, the settings in use otherwise.
  const kept =
    (sso.enabled && outcome === null && sso.test === null
      ? sso.settings
      : (sso.draft ?? sso.settings)) ?? emptySettings;
  const [settings, setSettings] = useState<SsoProviderSettings>(kept);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    outcome === 'tested' && sso.test === null && !fixed
      ? "This test can't be used any more. Test again."
      : null,
  );
  const [turningOff, setTurningOff] = useState(false);
  const [turningOn, setTurningOn] = useState<SsoUsableTest | null>(null);
  // Only a test from before counts then: a new one leaves this page and comes back.
  const [testUsed, setTestUsed] = useState(failed !== null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState('');
  const note = useRef<HTMLParagraphElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const testButton = useRef<HTMLButtonElement>(null);
  const turnOnButton = useRef<HTMLButtonElement>(null);
  const afterDialog = useRef<HTMLButtonElement | null>(null);

  // Back from the provider: to how the test ended.
  const cameBack = useRef(outcome !== null);
  useEffect(() => {
    if (cameBack.current) (alert.current ?? note.current)?.focus();
    cameBack.current = false;
  }, []);

  // Once the dialog is gone: nothing outside it takes the focus before.
  useEffect(() => {
    if (turningOn !== null) return;
    afterDialog.current?.focus();
    afterDialog.current = null;
  }, [turningOn]);

  const usableTest = testUsed ? null : sso.test;
  const tested =
    usableTest !== null && secret === '' && sso.draft !== null && sameSettings(settings, sso.draft);
  // The app keeps a secret for the issuer and client ID it was entered for, and for no other.
  const keepsSecretFor = (each: SsoProviderSettings | null) =>
    each !== null && each.issuer === settings.issuer && each.clientId === settings.clientId;
  const secretKept =
    (sso.hasClientSecret && keepsSecretFor(sso.settings)) || keepsSecretFor(sso.draft);

  const set = (change: Partial<SsoProviderSettings>) => {
    setSettings((now) => ({ ...now, ...change }));
    setSaved(false);
  };

  const closeTurnOn = (focus: HTMLButtonElement | null) => {
    afterDialog.current = focus;
    setTurningOn(null);
  };

  const test = (event: SyntheticEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    startSsoTest({ ...settings, ...(secret === '' ? {} : { clientSecret: secret }) })
      .then((location) => {
        browser.leave(location);
      })
      .catch((failure: unknown) => {
        setError(message(failure, "Couldn't start the test sign-in. Try again."));
        setBusy(false);
        // A try that failed at the provider ended the test before it.
        onReload();
      });
  };

  const valueWords: Record<Role, string> = {
    Admin: 'Value for Admin',
    Modeller: 'Value for Modeller',
    Viewer: 'Value for Viewer',
  };
  const shownError = error ?? failed;
  const canTest = on && !fixed;
  const hint = tested
    ? null
    : (usableTest === null
        ? 'Test the settings before you '
        : 'The settings have changed since the test. Test them again before you ') +
      (sso.enabled ? 'save them.' : 'turn SSO on.');
  const until =
    usableTest === null
      ? ''
      : new Date(usableTest.expiresAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        });
  const noteText = saved
    ? 'The settings are saved and in use. Nobody was signed out.'
    : tested
      ? 'The test sign-in worked and gave you the Admin role. These settings are tested but not in use yet: ' +
        (sso.enabled
          ? `people still sign in with the earlier ones. You can save them until ${until}.`
          : `people still sign in with local users. You can turn SSO on with them until ${until}.`)
      : sso.enabled
        ? null
        : "SSO isn't on yet. Test the settings first: you sign in at the provider, and it must give you the Admin role. A test changes nothing for anyone.";

  return (
    <section className="table-card sso-card" aria-labelledby="sso-title">
      <div className="sso-head">
        <div>
          <h2 id="sso-title">Single sign-on (SSO)</h2>
          <p>People sign in with your organisation&apos;s OpenID Connect provider.</p>
        </div>
        <label className="sso-switch">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            aria-label="SSO enabled"
            checked={on}
            disabled={fixed || busy}
            onChange={(event) => {
              setError(null);
              if (sso.enabled && !event.target.checked) setTurningOff(true);
              else onSwitch(event.target.checked);
            }}
          />
          Enabled
        </label>
      </div>

      {sso.managedBy === 'host' && (
        <p className="sso-note">
          SSO is set by the host&apos;s <code>OIDC_*</code> settings, so it can&apos;t be changed
          here.
        </p>
      )}
      {sso.recovery && (
        <p className="sso-note">
          The app was started with <code>SSO_RECOVERY</code>, which keeps SSO off. Remove it from
          the host and start the app again to turn SSO on.
        </p>
      )}
      <div role="status">
        {canTest && noteText !== null && (
          <p ref={note} className="sso-note" tabIndex={-1}>
            {noteText}
          </p>
        )}
      </div>
      {shownError !== null && (
        <p ref={alert} className="alert" role="alert" tabIndex={-1}>
          {shownError}
          {error === null && ' Nothing has changed.'}
        </p>
      )}

      <form className="d-form" noValidate aria-busy={busy || undefined} onSubmit={test}>
        <div className="field">
          <label htmlFor="sso-redirect">Redirect address</label>
          <div className="address-row">
            <input
              id="sso-redirect"
              className="address-field"
              type="text"
              readOnly
              value={sso.redirectUri}
              aria-describedby="sso-redirect-hint"
              onFocus={(event) => {
                event.currentTarget.select();
              }}
            />
            <button
              className="btn"
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(sso.redirectUri).then(
                  () => {
                    setCopied('Address copied');
                  },
                  () => {
                    setCopied("Couldn't copy. Select the address and copy it.");
                  },
                );
              }}
            >
              <Icon name="copy" size="sm" />
              Copy
            </button>
          </div>
          <p className="hint" id="sso-redirect-hint">
            Register this address at the provider first.
          </p>
          <p className="vh" role="status">
            {copied}
          </p>
        </div>

        <fieldset className="sso-fields" disabled={!on || fixed || busy}>
          <legend className="vh">Provider settings</legend>
          <div className="sso-grid">
            <TextField
              id="sso-issuer"
              label="Issuer"
              value={settings.issuer}
              onChange={(issuer) => {
                set({ issuer });
              }}
              hint="Exactly as the provider names it, starting with https://."
            />
            <TextField
              id="sso-client-id"
              label="Client ID"
              value={settings.clientId}
              onChange={(clientId) => {
                set({ clientId });
              }}
            />
            <TextField
              id="sso-client-secret"
              label="Client secret"
              type="password"
              required={!secretKept && sso.managedBy === 'app'}
              value={secret}
              onChange={(value) => {
                setSecret(value);
                setSaved(false);
              }}
              hint={
                sso.managedBy === 'host'
                  ? 'Never shown.'
                  : secretKept
                    ? 'Kept, and never shown. Enter one only to replace it.'
                    : 'Stored encrypted, and never shown again.'
              }
            />
            <TextField
              id="sso-roles-claim"
              label="Roles claim"
              value={settings.rolesClaim}
              onChange={(rolesClaim) => {
                set({ rolesClaim });
              }}
              hint="The ID token claim that holds a person's roles or groups."
            />
          </div>
          <div className="sso-grid sso-roles">
            {roles.map((role) => (
              <TextField
                key={role}
                id={`sso-role-${role}`}
                label={valueWords[role]}
                value={settings.roleValues[role]}
                onChange={(value) => {
                  set({ roleValues: { ...settings.roleValues, [role]: value } });
                }}
              />
            ))}
          </div>
          <p className="hint">
            Each role opens its own space only. Someone who needs several spaces needs several roles
            at the provider.
          </p>
        </fieldset>

        {canTest && (
          <div className="sso-actions">
            <button
              ref={testButton}
              type="submit"
              className={tested ? 'btn' : 'btn primary'}
              aria-disabled={busy || undefined}
            >
              {busy ? 'Going to the provider…' : 'Test'}
            </button>
            <button
              ref={turnOnButton}
              type="button"
              className={tested ? 'btn primary' : 'btn'}
              aria-disabled={!tested || busy || undefined}
              data-guarded={!tested || busy ? '' : undefined}
              aria-describedby={hint === null ? undefined : 'sso-on-hint'}
              onClick={() => {
                if (!tested || busy) return;
                setError(null);
                setTurningOn(usableTest);
              }}
            >
              {sso.enabled ? 'Save' : 'Turn on'}
            </button>
          </div>
        )}
        <div role="status">
          {canTest && hint !== null && (
            <p className="hint sso-on-hint" id="sso-on-hint">
              {hint}
            </p>
          )}
        </div>
      </form>

      {turningOn !== null && (
        <TurnOnDialog
          test={turningOn}
          enabled={sso.enabled}
          onCancel={() => {
            closeTurnOn(turnOnButton.current);
          }}
          onRefused={(reason) => {
            setTestUsed(true);
            setError(reason);
            closeTurnOn(testButton.current);
            onReload();
          }}
          onSaved={() => {
            setTestUsed(true);
            setSaved(true);
            closeTurnOn(turnOnButton.current);
            onReload();
          }}
        />
      )}

      {turningOff && (
        <TurnOffDialog
          onCancel={() => {
            setTurningOff(false);
          }}
        />
      )}
    </section>
  );
}
