import { useState } from 'react';
import { Banner, Button, Field } from '@suntek/ui';
import { ApiError } from '@suntek/ui';
import type { OperatorSession } from './session.js';

function message(err: unknown): string {
  if (err instanceof ApiError && (err.status === 401 || err.status === 400)) {
    return 'Those details were not accepted.';
  }
  if (err instanceof ApiError && err.code === 'RATE_LIMITED')
    return 'Too many attempts. Wait and try again.';
  return 'Sign-in is not available right now.';
}

/** Password, then the authenticator code (mandatory for operators). */
export function SignIn({
  session,
  notice,
  onSignedIn,
}: {
  session: OperatorSession;
  notice?: string | undefined;
  onSignedIn: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const step = async (fn: () => Promise<void>) => {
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

  return (
    <main className="console-auth" aria-labelledby="signin-title">
      <h1 id="signin-title">Suntek operator console</h1>
      {notice ? <Banner tone="info" title={notice} /> : null}
      {error ? <Banner tone="danger" title={error} /> : null}
      {challengeId === null ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void step(async () => {
              setChallengeId(await session.login(email, password));
              setPassword('');
            });
          }}
        >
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
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void step(async () => {
              await session.verify(challengeId, code);
              onSignedIn();
            });
          }}
        >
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
      )}
    </main>
  );
}
