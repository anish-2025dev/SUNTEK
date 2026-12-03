import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installShellRegistry } from '@suntek/ui';
import '@suntek/ui/tokens.css';
import './shell.css';
import { App } from './app.js';
import { ShellSession } from './session.js';

const registry = installShellRegistry();
const session = new ShellSession();
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App session={session} registry={registry} />
    </StrictMode>,
  );
}
