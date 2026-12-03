// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { Banner, Button, ErrorBoundary, Field } from './components.js';

afterEach(cleanup);

function Boom(): never {
  throw new Error('product crashed');
}

describe('ui primitives', () => {
  it('Field wires label, hint and error for assistive technology', () => {
    render(<Field label="Email" hint="Work address" error="Required" />);
    const input = screen.getByLabelText('Email');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = input.getAttribute('aria-describedby') ?? '';
    expect(described.split(' ')).toHaveLength(2);
    expect(screen.getByRole('alert').textContent).toBe('Required');
  });

  it('Button is disabled and aria-busy while busy', () => {
    render(<Button busy>Save</Button>);
    const b = screen.getByRole('button', { name: 'Save' });
    expect(b).toHaveProperty('disabled', true);
    expect(b.getAttribute('aria-busy')).toBe('true');
  });

  it('Banner uses alert semantics for warnings and status for info', () => {
    render(
      <>
        <Banner tone="warning" title="Read only" />
        <Banner tone="info" title="Heads up" />
      </>,
    );
    expect(screen.getByRole('alert').textContent).toContain('Read only');
    expect(screen.getByRole('status').textContent).toContain('Heads up');
  });

  it('ErrorBoundary contains a crash to its subtree and can reset', async () => {
    const original = console.error;
    console.error = () => undefined; // React logs caught errors; keep test output clean.
    try {
      render(
        <div>
          <p>Shell chrome</p>
          <ErrorBoundary
            fallback={(e, reset) => (
              <div>
                <span>Error: {e.message}</span>
                <button type="button" onClick={reset}>
                  Retry
                </button>
              </div>
            )}
          >
            <Boom />
          </ErrorBoundary>
        </div>,
      );
      expect(screen.getByText('Shell chrome')).toBeTruthy();
      expect(screen.getByText('Error: product crashed')).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(screen.getByText('Error: product crashed')).toBeTruthy();
    } finally {
      console.error = original;
    }
  });
});
