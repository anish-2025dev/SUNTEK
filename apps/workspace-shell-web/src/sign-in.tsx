import { useState, type SyntheticEvent } from 'react';
import { ApiError, Banner, Button, Field } from '@suntek/ui';
import type { Enrollment, OrganizationSummary, ShellSession } from './session.js';

type Step =
  | { kind: 'password' }
  | { kind: 'mfa'; challengeId: string }
  | { kind: 'enroll'; challengeId: string; enrollment: Enrollment }
  | { kind: 'recovery'; codes: string[]; organizations: OrganizationSummary[] };

function message(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Those details are not right. Try again.';
    if (err.code === 'ACCOUNT_LOCKED') return 'Too many attempts. Try again later.';
    if (err.code === 'RATE_LIMITED') return 'Too many attempts. Wait a moment and try again.';
  }
  return 'Something went wrong. Try again.';
}

export function SignIn({
  session,
  notice,
  onSignedIn,
}: {
  session: ShellSession;
  notice?: string | undefined;
  onSignedIn: (organizations: OrganizationSummary[]) => void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = (fn: () => Promise<void>) => async (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = run(async () => {
    const r = await session.login(email, password);
    setPassword('');
    if (r.status === 'authenticated') onSignedIn(r.organizations);
    else if (r.status === 'mfa_required') setStep({ kind: 'mfa', challengeId: r.challengeId });
    else
      setStep({
        kind: 'enroll',
        challengeId: r.challengeId,
        enrollment: await session.beginEnrollment(r.challengeId),
      });
  });

  const submitCode = run(async () => {
    if (step.kind === 'mfa') {
      onSignedIn(await session.verifyMfa(step.challengeId, code));
    } else if (step.kind === 'enroll') {
      const r = await session.confirmEnrollment(step.challengeId, code);
      setStep({ kind: 'recovery', codes: r.recoveryCodes, organizations: r.organizations });
    }
    setCode('');
  });

  return (
    <main className="shell-auth" aria-labelledby="sign-in-title">
      <h1 id="sign-in-title">Sign in to your workspace</h1>
      {notice ? <Banner tone="info" title={notice} /> : null}
      {error ? <Banner tone="danger" title={error} /> : null}
      {step.kind === 'password' ? (
        <form onSubmit={(e) => void submitPassword(e)}>
          <Field
            label="Email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
            }}
          />
          <Field
            label="Password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
          />
          <Button type="submit" busy={busy}>
            Continue
          </Button>
        </form>
      ) : null}
      {step.kind === 'enroll' ? (
        <section aria-label="Set up your authenticator">
          <p>Add this account to your authenticator app, then enter the 6-digit code.</p>
          <p>
            Setup key: <code data-testid="totp-secret">{step.enrollment.secretBase32}</code>
          </p>
        </section>
      ) : null}
      {step.kind === 'mfa' || step.kind === 'enroll' ? (
        <form onSubmit={(e) => void submitCode(e)}>
          <Field
            label="Authenticator code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            required
            value={code}
            onChange={(e) => {
              setCode(e.target.value.trim());
            }}
          />
          <Button type="submit" busy={busy}>
            Verify
          </Button>
        </form>
      ) : null}
      {step.kind === 'recovery' ? (
        <section aria-label="Recovery codes">
          <Banner tone="warning" title="Save your recovery codes now">
            <p>Each code works once if you lose your authenticator. They are shown only once.</p>
          </Banner>
          <ul data-testid="recovery-codes">
            {step.codes.map((c) => (
              <li key={c}>
                <code>{c}</code>
              </li>
            ))}
          </ul>
          <Button
            onClick={() => {
              onSignedIn(step.organizations);
            }}
          >
            I have saved them
          </Button>
        </section>
      ) : null}
    </main>
  );
}

export function OrgPicker({
  organizations,
  onPick,
  onSignOut,
}: {
  organizations: OrganizationSummary[];
  onPick: (organizationId: string) => Promise<void>;
  onSignOut: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="shell-auth" aria-labelledby="org-title">
      <h1 id="org-title">Choose an organization</h1>
      {error ? <Banner tone="danger" title={error} /> : null}
      {organizations.length === 0 ? (
        <p>You are not a member of any active organization.</p>
      ) : (
        <ul className="shell-org-list">
          {organizations.map((o) => (
            <li key={o.organizationId}>
              <Button
                variant="secondary"
                busy={busy === o.organizationId}
                onClick={() => {
                  setBusy(o.organizationId);
                  setError(null);
                  onPick(o.organizationId)
                    .catch(() => {
                      setError(`${o.displayName} is not available right now.`);
                    })
                    .finally(() => {
                      setBusy(null);
                    });
                }}
              >
                {o.displayName}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Button variant="secondary" onClick={onSignOut}>
        Sign out
      </Button>
    </main>
  );
}
