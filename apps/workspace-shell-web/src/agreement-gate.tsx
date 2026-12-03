import { useEffect, useState } from 'react';
import { ApiError, Banner, Button, type ApiClient } from '@suntek/ui';
import type { AgreementContent, MemberAgreement, Workspace } from './api-types.js';

function decode(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Shows one agreement's text (verified in the browser against its published hash) and accepts it. */
function AgreementCard({
  api,
  agreement,
  canAccept,
  onAccepted,
}: {
  api: ApiClient;
  agreement: MemberAgreement;
  canAccept: boolean;
  onAccepted: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    api
      .get<AgreementContent>(`/v1/me/agreements/${agreement.agreementId}/content`)
      .then(async (c) => {
        const bytes = decode(c.bodyBase64);
        if ((await sha256Hex(bytes)) !== agreement.bodySha256) {
          throw new Error('integrity');
        }
        if (cancelled) return;
        if (c.contentType === 'application/pdf') {
          url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
          setPdfUrl(url);
        } else {
          // Rendered as plain text: agreement markdown is never interpreted as HTML.
          setText(new TextDecoder().decode(bytes));
        }
      })
      .catch(() => {
        if (!cancelled) setError('The agreement text could not be loaded or verified.');
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, agreement.agreementId, agreement.bodySha256]);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/v1/me/agreements/${agreement.agreementId}/accept`, {
        acceptedSha256: agreement.bodySha256,
      });
      onAccepted();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? 'This agreement changed while you were reading it. Review the new version.'
          : 'Acceptance failed. Try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="shell-agreement" data-testid={`agreement-${agreement.agreementKey}`}>
      <h3>
        {agreement.title ?? agreement.agreementKey} (version {agreement.version})
      </h3>
      {error ? <Banner tone="danger" title={error} /> : null}
      {text !== null ? <pre className="shell-agreement__text">{text}</pre> : null}
      {pdfUrl ? (
        <p>
          <a href={pdfUrl} download={`${agreement.agreementKey}-v${agreement.version}.pdf`}>
            Download the agreement (PDF)
          </a>
        </p>
      ) : null}
      {canAccept ? (
        <Button
          busy={busy}
          disabled={text === null && pdfUrl === null}
          onClick={() => void accept()}
        >
          I accept on behalf of the organization
        </Button>
      ) : null}
    </article>
  );
}

export function AgreementGate({
  api,
  workspace,
  productKey,
  productName,
  onChanged,
}: {
  api: ApiClient;
  workspace: Workspace;
  productKey: string;
  productName: string;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<MemberAgreement[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .get<{ items: MemberAgreement[] }>('/v1/me/agreements')
      .then((r) => {
        if (!cancelled)
          setItems(r.items.filter((a) => a.productKey === productKey && a.acceptedAt === null));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, productKey]);

  const { isOwner, mfa } = workspace.member;
  return (
    <section data-testid="agreement-gate">
      <Banner tone="warning" title={`${productName} needs an agreement accepted`}>
        {isOwner && mfa ? (
          <p>Review and accept the agreements below to start using {productName}.</p>
        ) : isOwner ? (
          <p data-testid="agreement-needs-mfa">
            Sign in again with your authenticator app to accept agreements.
          </p>
        ) : (
          <p data-testid="agreement-waiting">
            Waiting for an owner of your organization to accept the agreement.
          </p>
        )}
      </Banner>
      {failed ? <Banner tone="danger" title="Agreements could not be loaded." /> : null}
      {items?.map((a) => (
        <AgreementCard
          key={a.agreementId}
          api={api}
          agreement={a}
          canAccept={isOwner && mfa}
          onAccepted={onChanged}
        />
      ))}
    </section>
  );
}
