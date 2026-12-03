import { useEffect, useRef, useState } from 'react';
import {
  Banner,
  Button,
  ErrorBoundary,
  ProductLoadError,
  type ProductRegistry,
  type ShellContext,
} from '@suntek/ui';
import type { ProductUiManifest } from '@suntek/contracts';

const REASONS: Record<string, string> = {
  load_error:
    'The product could not be loaded. It may be down, or its files did not match the version your organization approved.',
  timeout: 'The product took too long to start.',
  invalid_module: 'The product did not start correctly.',
  mount_error: 'The product failed while starting.',
};

export function ProductErrorCard({
  displayName,
  reason,
  onRetry,
}: {
  displayName: string;
  reason: string;
  onRetry: () => void;
}) {
  return (
    <div data-testid="product-error" data-reason={reason}>
      <Banner tone="danger" title={`${displayName} is unavailable`}>
        <p>{REASONS[reason] ?? REASONS.mount_error}</p>
        <p>Other products and your workspace are not affected.</p>
        <Button variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      </Banner>
    </div>
  );
}

interface Props {
  registry: ProductRegistry;
  manifest: ProductUiManifest;
  context: Omit<ShellContext, 'basePath' | 'productKey'>;
  displayName: string;
}

/**
 * Loads the pinned entry with SRI and mounts the product into its own element. Any failure (down,
 * integrity mismatch, timeout, crash in `mount`) is contained to this frame.
 */
function Frame({ registry, manifest, context, displayName }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { access, maintenance, organization, navigate } = context;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let cancelled = false;
    let unmount: (() => void) | undefined;
    setError(null);
    registry
      .load(document, {
        productKey: manifest.productKey,
        src: `${manifest.basePath}${manifest.entry}`,
        integrity: manifest.integrity,
      })
      .then((module) => {
        if (cancelled) return;
        try {
          unmount = module.mount(el, {
            productKey: manifest.productKey,
            basePath: manifest.basePath,
            organization,
            access,
            maintenance,
            navigate,
          });
        } catch {
          setError('mount_error');
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ProductLoadError ? err.reason : 'load_error');
      });
    return () => {
      cancelled = true;
      try {
        unmount?.();
      } catch {
        // A product that fails to unmount must not break navigation in the shell.
      }
      el.replaceChildren();
    };
  }, [registry, manifest, access, maintenance, organization, navigate, attempt]);

  return (
    <>
      {error ? (
        <ProductErrorCard
          displayName={displayName}
          reason={error}
          onRetry={() => {
            setAttempt((a) => a + 1);
          }}
        />
      ) : null}
      <div
        ref={host}
        className="shell-product-host"
        data-testid={`product-host-${manifest.productKey}`}
        hidden={error !== null}
      />
    </>
  );
}

export function ProductFrame(props: Props) {
  return (
    <ErrorBoundary
      fallback={(_e, reset) => (
        <ProductErrorCard displayName={props.displayName} reason="mount_error" onRetry={reset} />
      )}
    >
      <Frame key={`${props.manifest.productKey}:${props.manifest.integrity}`} {...props} />
    </ErrorBoundary>
  );
}
