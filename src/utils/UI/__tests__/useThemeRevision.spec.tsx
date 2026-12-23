import { renderHook, waitFor, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useThemeRevision } from '../useThemeRevision';

/** Runs a DOM change inside `act` and lets the observer's queued microtask and a macrotask land. */
const changeDocument = async (change: () => void): Promise<void> => {
    await act(async () => {
        change();
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });
    });
};

afterEach(() => {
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

    it('stops updating after unmount', async () => {
        const rendered = vi.fn();
        const { unmount } = renderHook(() => rendered(useThemeRevision()));

        await changeDocument(() => {
            document.documentElement.classList.add('light');
        });
        await waitFor(() => {
            expect(rendered.mock.calls.length).toBeGreaterThan(1);
        });

        unmount();
        const callsAtUnmount = rendered.mock.calls.length;
        await changeDocument(() => {
            document.documentElement.classList.add('dark');
        });

        expect(rendered.mock.calls.length).toBe(callsAtUnmount);
    });
});
