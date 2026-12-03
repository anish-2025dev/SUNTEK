import {
  useId,
  useState,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { Button, Dialog } from '@suntek/ui';

export function SelectField({
  label,
  options,
  ...select
}: SelectHTMLAttributes<HTMLSelectElement> & {
  label: string;
  options: readonly (string | { value: string; label: string })[];
}) {
  const id = useId();
  return (
    <div className="st-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} {...select}>
        {options.map((o) => {
          const { value, label: text } = typeof o === 'string' ? { value: o, label: o } : o;
          return (
            <option key={value} value={value}>
              {text}
            </option>
          );
        })}
      </select>
    </div>
  );
}

export function TextAreaField({
  label,
  ...area
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  const id = useId();
  return (
    <div className="st-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} {...area} />
    </div>
  );
}

/**
 * Shows a secret exactly once (owner invite token, webhook signing secret). It lives only in the
 * caller's state; closing the dialog is the only way out and the caller must then drop it.
 */
export function OneTimeSecret({
  title,
  secret,
  onClose,
  children,
}: {
  title: string;
  secret: string | null;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open={secret !== null} title={title} onClose={onClose}>
      <p>This is shown only once. Store it securely now; it cannot be retrieved again.</p>
      {children}
      <p>
        <code className="console-secret" data-testid="one-time-secret">
          {secret}
        </code>
      </p>
      <p>
        <Button
          variant="secondary"
          onClick={() => {
            if (!secret) return;
            navigator.clipboard
              .writeText(secret)
              .then(() => {
                setCopied(true);
              })
              .catch(() => undefined);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>{' '}
        <Button
          onClick={() => {
            setCopied(false);
            onClose();
          }}
        >
          I have stored it
        </Button>
      </p>
    </Dialog>
  );
}

export function LoadMore({
  hasMore,
  loading,
  onMore,
}: {
  hasMore: boolean;
  loading: boolean;
  onMore: () => void;
}) {
  if (!hasMore) return null;
  return (
    <Button variant="secondary" busy={loading} onClick={onMore}>
      Load more
    </Button>
  );
}

export function when(iso: string | null): string {
  return iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '—';
}
