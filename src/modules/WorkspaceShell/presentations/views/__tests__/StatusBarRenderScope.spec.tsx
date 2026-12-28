import { useSyncExternalStore } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { StatusBar } from '../StatusBar';

type UndoView = { canUndo: boolean; canRedo: boolean; lastAction: { label: string } | null; undoCount: number };

type CollabView = {
    connectionStatus: 'disconnected' | 'connected';
    isEnabled: boolean;
    isHost: boolean;
    peers: { id: string; isConnected: boolean }[];
};

const live = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const undo: UndoView = { canUndo: false, canRedo: false, lastAction: null, undoCount: 0 };
    const collab: CollabView = { connectionStatus: 'disconnected', isEnabled: false, isHost: false, peers: [] };
    return { listeners, undo, collab, selection: '', footerRenders: 0 };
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

vi.mock('#/modules/WorkspaceShell/presentations/hooks/useUndoState', () => ({
    useUndoState: (): UndoView => useSyncExternalStore(subscribe, () => live.undo),
}));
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
    it('a new undo step and selection update their readouts without rendering the footer body again', () => {
        render(
            <TooltipProvider delayDuration={0}>
                <StatusBar />
            </TooltipProvider>
        );
        fireEvent.click(screen.getByRole('button', { name: 'Audio starting' }));
        const rendersAfterMount = live.footerRenders;
        expect(rendersAfterMount).toBeGreaterThan(0);
        expect(screen.getByText('0 undos')).toBeTruthy();

        act(() => {
            live.undo = { canUndo: true, canRedo: false, lastAction: { label: 'Detect transients' }, undoCount: 1 };
            live.selection = '1 clip';
            publish();
        });

        expect(screen.getByText('1 undo')).toBeTruthy();
        expect(screen.getByText('Last: Detect transients')).toBeTruthy();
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
