import { useSyncExternalStore } from 'react';

import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { StatusBar } from '../StatusBar';

type CollabView = {
    connectionStatus: 'disconnected' | 'connected';
    isEnabled: boolean;
    isHost: boolean;
    peers: { id: string; isConnected: boolean }[];
};

const live = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const collab: CollabView = { connectionStatus: 'disconnected', isEnabled: false, isHost: false, peers: [] };
    return { listeners, collab, selection: '', footerRenders: 0 };
});

const subscribe = (listener: () => void): (() => void) => {
    live.listeners.add(listener);
    return () => live.listeners.delete(listener);
};
const publish = (): void => {
    for (const listener of live.listeners) {
        listener();
    }
};

vi.mock('#/modules/WorkspaceShell/presentations/hooks/useSelectionLabel', () => ({
    useSelectionLabel: (): string => useSyncExternalStore(subscribe, () => live.selection),
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useCollaborationState', () => ({
    useCollaborationState: (): CollabView => useSyncExternalStore(subscribe, () => live.collab),
}));
// StatusBar calls this hook once per render of its own body.
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useStatusBarMetrics', () => ({
    useStatusBarMetrics: () => {
        live.footerRenders++;
    },
}));

describe('StatusBar render scope', () => {
    it('a new selection updates its readout without rendering the footer body again', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <StatusBar />
            </TooltipProvider>
        );
        const rendersAfterMount = live.footerRenders;
        expect(rendersAfterMount).toBeGreaterThan(0);

        act(() => {
            live.selection = '1 clip';
            publish();
        });

        expect(screen.getByRole('status', { name: '1 clip' }).textContent).toBe('1 clip');
        expect(live.footerRenders).toBe(rendersAfterMount);
    });

    it('a collaboration change after mount updates the words without rendering the footer body again', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <StatusBar />
            </TooltipProvider>
        );
        const rendersAfterMount = live.footerRenders;
        const button = screen.getByTestId('toggle-collaboration');
        expect(button.textContent).toBe('Just you here');

        act(() => {
            live.collab = {
                connectionStatus: 'connected',
                isEnabled: true,
                isHost: false,
                peers: [
                    { id: 'a', isConnected: true },
                    { id: 'b', isConnected: true },
                ],
            };
            publish();
        });

        expect(button.textContent).toBe('3 people here');
        expect(live.footerRenders).toBe(rendersAfterMount);
    });
});
