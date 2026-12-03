import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter } from 'react-router';
import { Banner, Button, type ProductRegistry } from '@suntek/ui';
import { OrgPicker, SignIn } from './sign-in.js';
import type { OrganizationSummary, SessionState, ShellSession } from './session.js';
import { WorkspaceView } from './workspace.js';

export function App({ session, registry }: { session: ShellSession; registry: ProductRegistry }) {
  const [state, setState] = useState<SessionState>({ kind: 'loading' });
  const [fatal, setFatal] = useState(false);

  const resume = useCallback(
    (notice?: string) => {
      setFatal(false);
      session
        .resume()
        .then((s) => {
          setState(s.kind === 'signed_out' && notice ? { kind: 'signed_out', notice } : s);
        })
        .catch(() => {
          setFatal(true);
        });
    },
    [session],
  );

  useEffect(() => {
    resume();
  }, [resume]);

  const enter = useCallback(
    async (organizationId: string, organizations?: OrganizationSummary[]) => {
      await session.switchOrganization(organizationId);
      setState((s) => ({
        kind: 'in_org',
        organizationId,
        organizations: organizations ?? ('organizations' in s ? s.organizations : []),
      }));
    },
    [session],
  );

  const signOut = useCallback(() => {
    void session.logout().finally(() => {
      setState({ kind: 'signed_out', notice: 'You have signed out.' });
    });
  }, [session]);

  const sessionLost = useCallback(() => {
    resume('Your session ended. Sign in again.');
  }, [resume]);

  if (fatal) {
    return (
      <main className="shell-auth">
        <Banner tone="danger" title="Suntek is not reachable right now">
          <Button
            variant="secondary"
            onClick={() => {
              resume();
            }}
          >
            Try again
          </Button>
        </Banner>
      </main>
    );
  }
  switch (state.kind) {
    case 'loading':
      return <p role="status">Loading…</p>;
    case 'signed_out':
      return (
        <SignIn
          session={session}
          notice={state.notice}
          onSignedIn={(organizations) => {
            const only = organizations.length === 1 ? organizations[0] : undefined;
            if (only)
              void enter(only.organizationId, organizations).catch(() => {
                setState({ kind: 'choose_org', organizations });
              });
            else setState({ kind: 'choose_org', organizations });
          }}
        />
      );
    case 'choose_org':
      return (
        <OrgPicker
          organizations={state.organizations}
          onPick={(id) => enter(id, state.organizations)}
          onSignOut={signOut}
        />
      );
    case 'in_org':
      return (
        <BrowserRouter>
          <WorkspaceView
            key={state.organizationId}
            api={session.api}
            registry={registry}
            organizationId={state.organizationId}
            organizations={state.organizations}
            onSwitch={(id) => enter(id)}
            onSignOut={signOut}
            onSessionLost={sessionLost}
          />
        </BrowserRouter>
      );
  }
}
