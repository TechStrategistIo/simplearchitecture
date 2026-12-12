import { passwordProblem } from '@simplearchitecture/shared';
import { useRef, useState, type SyntheticEvent } from 'react';
import { ApiRequestError, changeOwnPassword } from '../api';
import { Modal } from '../modelling/dialogs';

/**
 * A local user changes their own password (account menu → Change password). The user stays signed
 * in here; their other sessions end.
 */
export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  const save = (event: SyntheticEvent) => {
    event.preventDefault();
    if (saving) return;
    if (current === '') {
      setError('Enter your current password.');
      return;
    }
    const problem = passwordProblem(next);
    if (problem !== undefined) {
      setError(problem);
      return;
    }
    if (next !== repeat) {
      setError("The new passwords don't match.");
      return;
    }
    setSaving(true);
    setError(null);
    changeOwnPassword({ currentPassword: current, newPassword: next })
      .then(() => {
        setChanged(true);
        setSaving(false);
        // After the render that shows the button.
        setTimeout(() => close.current?.focus(), 0);
      })
      .catch((failure: unknown) => {
        setError(
          failure instanceof ApiRequestError && failure.status !== 0 && failure.status < 500
            ? failure.message
            : "Couldn't change the password. Try again.",
        );
        setSaving(false);
      });
  };

  const field = (id: string, label: string, value: string, set: (value: string) => void) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        ref={id === 'own-current' ? first : undefined}
        id={id}
        type="password"
        autoComplete={id === 'own-current' ? 'current-password' : 'new-password'}
        value={value}
        readOnly={saving}
        onChange={(event) => {
          set(event.target.value);
        }}
      />
    </div>
  );

  return (
    <Modal
      id="own-password"
      className="property-dialog"
      onCancel={onClose}
      busy={saving}
      initialFocus={first}
      describedBy="own-password-text"
    >
      {changed ? (
        <div>
          <h2 id="own-password-title">Password changed</h2>
          <p id="own-password-text" role="status">
            Your password is changed. You stay signed in here; anywhere else you are signed out.
          </p>
          <div className="row">
            <button ref={close} className="btn primary" type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <form className="d-form" noValidate aria-busy={saving || undefined} onSubmit={save}>
          <div className="property-dialog-body">
            <h2 id="own-password-title">Change password</h2>
            <p id="own-password-text">
              At least 12 characters. A few words together make a good one.
            </p>
            {error !== null && (
              <p className="alert" role="alert">
                {error}
              </p>
            )}
            {field('own-current', 'Current password', current, setCurrent)}
            {field('own-new', 'New password', next, setNext)}
            {field('own-repeat', 'Type it again', repeat, setRepeat)}
          </div>
          <div className="row">
            <button
              className="btn"
              type="button"
              aria-disabled={saving || undefined}
              onClick={() => {
                if (!saving) onClose();
              }}
            >
              Cancel
            </button>
            <button type="submit" className="btn primary" aria-disabled={saving || undefined}>
              {saving ? 'Changing…' : 'Change password'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
