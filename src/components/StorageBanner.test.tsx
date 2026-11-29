import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import StorageBanner from './StorageBanner';
import { ToastProvider } from './Toast';
import { MemoryRouter } from 'react-router-dom';
import { reportPersistFailure, resetPersistStatusForTests } from '../lib/persistStatus';

/* The banner's copy is chosen from the COMPLETE set of pending failures:
   a quota failure keeps its reload-loss warning even when a coexisting lab
   lock entry is listed first, and the unchanged-data message appears only
   when a lock failure is the ONLY problem (nothing ran, nothing was lost). */

beforeEach(() => {
  resetPersistStatusForTests();
});
afterEach(() => {
  resetPersistStatusForTests();
  cleanup();
});

function harness() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <StorageBanner />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe('StorageBanner copy selection', () => {
  it('a lock-ONLY failure says the data is UNCHANGED — never a lost-on-reload claim', async () => {
    harness();
    reportPersistFailure('lock', 'gambit.mistakeLab.v1', 'mistake lab', 'Safe concurrent editing is unavailable in this browser, so this change was NOT saved to protect your data.');
    await waitFor(() => expect(screen.getByText(/Change not applied — safe concurrent editing unavailable/)).toBeTruthy());
    expect(screen.getByText(/Your saved data is unchanged/)).toBeTruthy();
    expect(screen.queryByText(/will be lost on reload/)).toBeNull();
  });

  it('a QUOTA failure keeps its reload-loss warning even with a coexisting lock entry', async () => {
    harness();
    // the lock entry is listed FIRST — it must not suppress the quota warning
    reportPersistFailure('lock', 'gambit.mistakeLab.v1', 'mistake lab', 'Safe concurrent editing is unavailable in this browser, so this change was NOT saved to protect your data.');
    reportPersistFailure('quota', 'gambit.profile', 'profile', 'storage rejected the write (quota)');
    await waitFor(() => expect(screen.getByText(/will be lost on reload until space is freed/)).toBeTruthy());
  });
});
