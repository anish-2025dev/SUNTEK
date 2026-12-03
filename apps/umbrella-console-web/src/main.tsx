import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@suntek/ui/tokens.css';
import './console.css';
import { App } from './app.js';
import { OperatorSession } from './session.js';

const session = new OperatorSession();
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App session={session} />
    </StrictMode>,
  );
}
