import test from 'node:test';
import assert from 'node:assert/strict';
import { printReceipt } from './print.ts';

type PrintResult = 'ok' | 'cancelled' | 'error';

function withMockWindow(
  mobpos: { printReceipt?: () => Promise<PrintResult> } | undefined,
  run: (calls: { browserPrints: number }) => Promise<void> | void
) {
  return async () => {
    const calls = { browserPrints: 0 };
    const original = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      mobpos,
      print: () => {
        calls.browserPrints += 1;
      },
    };
    try {
      await run(calls);
    } finally {
      if (original === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = original;
    }
  };
}

test(
  'desktop: prints through the system print dialog bridge without browser fallback',
  withMockWindow({ printReceipt: async () => 'ok' }, async (calls) => {
    await printReceipt();
    assert.equal(calls.browserPrints, 0, 'browser window.print must not fire after a successful dialog print');
  })
);

test(
  'desktop: a cashier cancelling the print dialog is respected (no fallback re-print)',
  withMockWindow({ printReceipt: async () => 'cancelled' }, async (calls) => {
    await printReceipt();
    assert.equal(calls.browserPrints, 0, 'cancelled dialog must not fall back to window.print');
  })
);

test(
  'desktop: a failed dialog print falls back to browser printing',
  withMockWindow({ printReceipt: async () => 'error' }, async (calls) => {
    await printReceipt();
    assert.equal(calls.browserPrints, 1, 'failed desktop print should fall back to window.print');
  })
);

test(
  'browser: no desktop bridge uses the normal browser print dialog',
  withMockWindow(undefined, async (calls) => {
    await printReceipt();
    assert.equal(calls.browserPrints, 1, 'browser build should call window.print');
  })
);
