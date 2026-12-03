import { ApiError, Banner } from '@suntek/ui';

/** Operator-facing text for a failed request: never raw server internals, always the reference. */
export function errorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return 'Network error. The change may or may not have been applied; submitting the same form again is safe.';
  }
  if (err.status === 403) return 'Your role cannot do this.';
  if (err.status === 401) return 'Your session ended. Sign in again.';
  if (err.code === 'RATE_LIMITED') return 'Too many requests. Wait a moment and try again.';
  return err.message;
}

export function ErrorBanner({
  error,
  title = 'The request failed',
}: {
  error: unknown;
  title?: string;
}) {
  if (!error) return null;
  const ref = error instanceof ApiError ? error.requestId : undefined;
  return (
    <Banner tone="danger" title={title} testId="error">
      <p>{errorMessage(error)}</p>
      {ref ? <p className="console-muted">Reference: {ref}</p> : null}
    </Banner>
  );
}
