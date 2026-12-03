import type { ReactNode } from 'react';
import { useId } from 'react';
import { ApiError, Banner } from '@suntek/ui';

/** Plain-language text for a failed request; never raw server internals. */
export function errorText(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return 'Network error. The change may or may not have been saved; trying again is safe.';
  }
  if (err.code === 'VERSION_CONFLICT') {
    return 'Someone else changed this in the meantime. The latest version is shown; check it and try again.';
  }
  if (
    err.code === 'MFA_REQUIRED' ||
    (err.status === 403 && err.details?.reason === 'mfa_required')
  ) {
    return 'Sign in with your authenticator app to make this change.';
  }
  if (err.status === 403) return err.message || 'You cannot make this change.';
  if (err.status === 401) return 'Your session ended. Sign in again.';
  if (err.code === 'RATE_LIMITED') return 'Too many requests. Wait a moment and try again.';
  return err.message;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const ref = error instanceof ApiError ? error.requestId : undefined;
  return (
    <Banner tone="danger" title="That did not work" testId="org-error">
      <p>{errorText(error)}</p>
      {ref ? <p className="shell-muted">Reference: {ref}</p> : null}
    </Banner>
  );
}

export function isConflict(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'VERSION_CONFLICT';
}

export function Select({
  label,
  value,
  onChange,
  children,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="st-field">
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        {children}
      </select>
    </div>
  );
}

export function StatusTag({ status }: { status: string }) {
  return <span className={`shell-tag shell-tag--${status}`}>{status.replace('_', ' ')}</span>;
}
