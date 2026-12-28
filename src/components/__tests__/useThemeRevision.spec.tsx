import { renderHook, waitFor, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useThemeRevision } from '../useThemeRevision';

/** Runs a DOM change inside `act` so the observer's queued microtasks and the state update they schedule are flushed. */
const changeDocument = async (change: () => void): Promise<void> => {
    await act(async () => {
        change();
    });
};

afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.className = '';
    document.documentElement.removeAttribute('style');
});

describe('useThemeRevision', () => {
    it('starts at zero before the theme has changed', () => {
        const { result } = renderHook(() => useThemeRevision());

        expect(result.current).toBe(0);
    });

    it('changes when the document theme class changes', async () => {
        const { result } = renderHook(() => useThemeRevision());

        await changeDocument(() => {
            document.documentElement.classList.add('light');
        });

        await waitFor(() => {
            expect(result.current).toBeGreaterThan(0);
        });
    });

    it('changes when a screen token is written to the document style', async () => {
        const { result } = renderHook(() => useThemeRevision());
        const before = result.current;

        await changeDocument(() => {
            document.documentElement.style.setProperty('--color-screen', '#ffffff');
        });

        await waitFor(() => {
            expect(result.current).toBeGreaterThan(before);
        });
    });

    it('stops watching the document after unmount', async () => {
        const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
        const rendered = vi.fn();
        const { unmount } = renderHook(() => rendered(useThemeRevision()));

        await changeDocument(() => {
            document.documentElement.classList.add('light');
        });
        await waitFor(() => {
            expect(rendered.mock.calls.length).toBeGreaterThan(1);
        });

        // React ignores state updates after unmount, so the render count alone cannot show the observer left.
        disconnect.mockClear();
        unmount();
        expect(disconnect).toHaveBeenCalledOnce();
        const callsAtUnmount = rendered.mock.calls.length;
        await changeDocument(() => {
            document.documentElement.classList.add('dark');
        });

        expect(rendered.mock.calls.length).toBe(callsAtUnmount);
    });
});
