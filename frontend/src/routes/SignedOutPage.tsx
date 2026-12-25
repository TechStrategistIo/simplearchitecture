import {
  maxDisplayNameLength,
  passwordProblem,
  type SignInMethodResponse,
} from '@simplearchitecture/shared';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { ApiRequestError, getSignInMethod, signInLocally } from '../api';
import { useBranding } from '../branding';
import { BrandLogo } from '../shell/BrandLogo';

/** After a sign-in in the page itself: load the app again, at the same address, signed in. */
function reloadSignedIn(): void {
  window.location.reload();
}

/**
 * The form for local users: email address and password, then, on a first sign-in or after a reset,
 * a new password typed twice. `firstSignIn`: nobody has signed in yet, so the first Admin gives the
 * initial password alone, and then their full name and email address with the new one.
 */
function LocalSignInForm({
  firstSignIn,
  onSignedIn,
}: {
  firstSignIn: boolean;
  onSignedIn: () => void;
}) {
  // What they sign in with: an email address, or a user name from before those.
  const [signInName, setSignInName] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [profileRequired, setProfileRequired] = useState(false);
  const [step, setStep] = useState<'sign-in' | 'new-password'>('sign-in');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fullNameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const newPasswordInput = useRef<HTMLInputElement>(null);

  // The first field of the second step.
  useEffect(() => {
    if (step === 'new-password') (fullNameInput.current ?? newPasswordInput.current)?.focus();
  }, [step]);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (busy) return;
    if (firstSignIn ? password === '' : signInName.trim() === '' || password === '') {
      setError(
        firstSignIn
          ? 'Enter the initial admin password.'
          : 'Enter your email address and password.',
      );
      return;
    }
    if (step === 'new-password') {
      // Whether it is a valid address is the server's to say; the browser's own check comes first.
      if (profileRequired && fullName.trim() === '') {
        setError('Enter your full name.');
        return;
      }
      if (
        profileRequired &&
        (email.trim() === '' || emailInput.current?.validity.valid === false)
      ) {
        setError('Enter a valid email address.');
        return;
      }
      const problem = passwordProblem(newPassword, profileRequired ? email : signInName);
      if (problem !== undefined) {
        setError(problem);
        return;
      }
      if (newPassword !== repeat) {
        setError("The new passwords don't match.");
        return;
      }
    }
    setBusy(true);
    setError(null);
    signInLocally({
      ...(firstSignIn ? {} : { email: signInName }),
      password,
      ...(step === 'new-password'
        ? { setup: { newPassword, ...(profileRequired ? { name: fullName, email } : {}) } }
        : {}),
    })
      .then((answer) => {
        if (answer.result === 'signed-in') {
          onSignedIn();
          return;
        }
        setProfileRequired(answer.profileRequired);
        setStep('new-password');
        setBusy(false);
      })
      .catch((failure: unknown) => {
        setError(
          failure instanceof ApiRequestError && failure.status !== 0
            ? failure.message
            : "The server can't be reached. Try again.",
        );
        setBusy(false);
      });
  };

  return (
    <form
      className="local-sign-in d-form"
      noValidate
      onSubmit={submit}
      aria-busy={busy || undefined}
    >
      {error !== null && (
        <p className="alert" role="alert">
          {error}
        </p>
      )}
      {step === 'sign-in' ? (
        <>
          {firstSignIn ? (
            <p>
              Nobody has signed in yet. Enter the initial admin password from the app&apos;s
              settings to set up the first Admin.
            </p>
          ) : (
            <div className="field">
              <label htmlFor="sign-in-name">Email address</label>
              {/* Not type="email": a user from before email sign-in may still use a user name. */}
              <input
                id="sign-in-name"
                name="username"
                inputMode="email"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={signInName}
                readOnly={busy}
                onChange={(event) => {
                  setSignInName(event.target.value);
                }}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="sign-in-password">
              {firstSignIn ? 'Initial admin password' : 'Password'}
            </label>
            <input
              id="sign-in-password"
              type="password"
              name="password"
              autoComplete={firstSignIn ? 'off' : 'current-password'}
              value={password}
              readOnly={busy}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          </div>
        </>
      ) : (
        <>
          <p id="new-password-text">
            {profileRequired ? (
              <>
                From now on you sign in with your email address and a new password of at least 12
                characters.
              </>
            ) : (
              <>
                Choose a new password for <b>{signInName.trim()}</b>: at least 12 characters.
              </>
            )}{' '}
            A few words together make a good one.
          </p>
          {/* For password managers: the account the new password is for. */}
          <input
            type="text"
            className="vh"
            name="username"
            autoComplete="username"
            value={profileRequired ? email : signInName}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          {profileRequired && (
            <div className="field">
              <label htmlFor="sign-in-full-name">Full name</label>
              <input
                ref={fullNameInput}
                id="sign-in-full-name"
                name="name"
                autoComplete="name"
                aria-required="true"
                maxLength={maxDisplayNameLength}
                value={fullName}
                readOnly={busy}
                onChange={(event) => {
                  setFullName(event.target.value);
                }}
              />
            </div>
          )}
          {profileRequired && (
            <div className="field">
              <label htmlFor="sign-in-email">Email address</label>
              <input
                ref={emailInput}
                id="sign-in-email"
                type="email"
                name="email"
                autoComplete="email"
                aria-required="true"
                value={email}
                readOnly={busy}
                onChange={(event) => {
                  setEmail(event.target.value);
                }}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="sign-in-new-password">New password</label>
            <input
              ref={newPasswordInput}
              id="sign-in-new-password"
              type="password"
              name="new-password"
              autoComplete="new-password"
              aria-describedby="new-password-text"
              value={newPassword}
              readOnly={busy}
              onChange={(event) => {
                setNewPassword(event.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="sign-in-repeat">Type it again</label>
            <input
              id="sign-in-repeat"
              type="password"
              autoComplete="new-password"
              value={repeat}
              readOnly={busy}
              onChange={(event) => {
                setRepeat(event.target.value);
              }}
            />
          </div>
        </>
      )}
      <button className="btn primary lg" type="submit" aria-disabled={busy || undefined}>
        {busy ? 'Signing in…' : step === 'sign-in' ? 'Sign in' : 'Save and sign in'}
      </button>
    </form>
  );
}

/**
 * Shown when nobody is signed in. With a provider, sign-in runs through the API (/auth/login),
 * not in the browser. With local users, the page asks for the email address and password itself.
 */
export function SignedOutPage({
  ended = false,
  onSignedIn = reloadSignedIn,
}: {
  ended?: boolean;
  /** Tests: what happens after a local sign-in. */
  onSignedIn?: () => void;
}) {
  const [params] = useSearchParams();
  const { title } = useBranding();
  const { pathname, search } = useLocation();
  const [method, setMethod] = useState<SignInMethodResponse | null>(null);
  const failed = params.get('signin') === 'failed';
  // The API's sign-in rate limit (per network address) sends the browser here.
  const busy = params.get('signin') === 'busy';
  // Come back to this page after signing in. The API accepts only paths inside the app's spaces.
  const here = `${pathname}${search}`;
  const signInUrl =
    pathname === '/' ? '/auth/login' : `/auth/login?returnTo=${encodeURIComponent(here)}`;

  useEffect(() => {
    const controller = new AbortController();
    getSignInMethod(controller.signal).then(setMethod, () => {
      // Unknown: the Sign in link. With local users, /auth/login brings the browser back here.
      if (!controller.signal.aborted) setMethod({ method: 'oidc', firstSignIn: false });
    });
    return () => {
      controller.abort();
    };
  }, []);

  return (
    <main className="app-message signed-out">
      <section className="message-card">
        <BrandLogo className="brand-logo signed-out-logo" />
        <h1>{title}</h1>
        {failed && (
          <p className="alert" role="alert">
            Sign-in didn&apos;t complete. Please try again.
          </p>
        )}
        {busy && (
          <p className="alert" role="alert">
            Too many sign-in attempts from your network. Wait a minute and try again.
          </p>
        )}
        {ended && (
          <p className="alert" role="alert">
            Your session ended. Sign in again to continue.
          </p>
        )}
        {method?.method === 'oidc' && (
          <>
            <p>Sign in with your work account to continue.</p>
            {/* A full-page navigation (not a router link): the API redirects on to the provider. */}
            <a className="btn primary lg" href={signInUrl}>
              Sign in
            </a>
          </>
        )}
        {method?.method === 'local' && (
          <LocalSignInForm firstSignIn={method.firstSignIn} onSignedIn={onSignedIn} />
        )}
      </section>
    </main>
  );
}
