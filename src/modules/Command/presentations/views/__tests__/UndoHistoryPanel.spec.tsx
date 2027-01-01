import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { type ReadableStore } from '#/infra/store/types';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AppActionConflictError } from '../../../errors/AppActionExecutionError';
import { type UndoEntry } from '../../../models/UndoEntry';
import { undoStore } from '../../../stores/undoStore';
import { UndoHistoryPanel } from '../UndoHistoryPanel';

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store, defaultValue) => {
        if (store?.name === 'workspaceStore') {
            return { undoHistoryOpen: true };
        }
        return defaultValue;
    }),
}));

// The panel gates on a selector over the open flag; read it through the spec's useStore fixture.
vi.mock('#/infra/store/useStoreSelector', async () => {
    const { useStore } = await import('#/infra/store/useStore');
    return {
        useStoreSelector: (store: ReadableStore<unknown>, selector: (state: unknown) => unknown) =>
            selector(useStore(store)),
    };
});

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: { name: 'workspaceStore' },
    undoHistoryFocusRequestStore: {
        name: 'undoHistoryFocusRequestStore',
        getSnapshot: () => ({ openedFrom: null }),
    },
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeUndoHistory: vi.fn(),
    clearUndoHistoryFocusRequest: vi.fn(),
    focusUndoHistoryOpener: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn() },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Command/useCases/moveHistoryToStep', () => ({
    moveHistoryToStep: vi.fn().mockResolvedValue(undefined),
}));

const { useStore } = await import('#/infra/store/useStore');
const { closeUndoHistory } = await import('#/modules/WorkspaceShell/useCases');
const { moveHistoryToStep } = await import('#/modules/Command/useCases/moveHistoryToStep');

function entry(id: string, groupId?: string): UndoEntry {
    const row: UndoEntry = {
        kind: 'callback',
        id,
        label: id,
        timestamp: 0,
        source: 'manual',
        undo: () => undefined,
        redo: () => undefined,
    };
    if (groupId) {
        row.groupId = groupId;
    }
    return row;
}

/** Opens the panel over the real undo history. */
function openPanelOverHistory(): void {
    (useStore as ReturnType<typeof vi.fn>).mockImplementation((store, defaultValue) => {
        if (store?.name === 'workspaceStore') {
            return { undoHistoryOpen: true };
        }
        return store.getSnapshot() ?? defaultValue;
    });
}

describe('UndoHistoryPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(moveHistoryToStep).mockResolvedValue(undefined);
        undoStore.set({ past: [], future: [] });
    });

    it('should render null when panel is closed', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: false };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        const { container } = render(<UndoHistoryPanel />);
        expect(container.firstChild).toBeNull();
    });

    it('should render panel when open', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: true };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        const { container } = render(<UndoHistoryPanel />);
        expect(screen.getByText(/Undo History/i)).toBeInTheDocument();
        // The Undo key ends 6px above the project bar's bottom edge, so 10px opens 4px under the bar.
        expect(container.firstElementChild).toHaveClass('top-full', 'left-0', 'mt-[10px]');
    });

    it('should render empty state when no history', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: true };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        render(<UndoHistoryPanel />);
        expect(screen.getByText(/No history yet/i)).toBeInTheDocument();
    });

    it('should render close button', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: true };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        render(<UndoHistoryPanel />);
        expect(screen.getByLabelText(/Close undo history/i)).toBeInTheDocument();
    });

    it('should call closeUndoHistory when close button is clicked', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: true };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        render(<UndoHistoryPanel />);
        const closeButton = screen.getByLabelText(/Close undo history/i);
        fireEvent.click(closeButton);
        expect(closeUndoHistory).toHaveBeenCalled();
    });

    it('lists a grouped gesture as one row and keeps a clicked older past step applied', () => {
        undoStore.set({
            past: [
                entry('first'),
                entry('drag a', 'drag'),
                entry('drag b', 'drag'),
                entry('drag c', 'drag'),
                entry('last'),
            ],
            future: [],
        });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        expect(screen.getByText('drag c')).toBeInTheDocument();
        expect(screen.queryByText('drag a')).not.toBeInTheDocument();
        expect(screen.queryByText('drag b')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('drag c'));
        expect(moveHistoryToStep).toHaveBeenCalledWith('drag c', { onError: expect.any(Function) });
    });

    it('redoes through the whole clicked future step', () => {
        undoStore.set({
            past: [entry('first')],
            future: [entry('drag a', 'drag'), entry('drag b', 'drag'), entry('drag c', 'drag'), entry('last')],
        });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        expect(screen.queryByText('drag b')).not.toBeInTheDocument();
        expect(screen.queryByText('drag c')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('drag a'));
        expect(moveHistoryToStep).toHaveBeenCalledWith('drag c', { onError: expect.any(Function) });

        fireEvent.click(screen.getByText('last'));
        expect(moveHistoryToStep).toHaveBeenLastCalledWith('last', { onError: expect.any(Function) });
    });

    it('leaves a fully inert unit out of the rows', () => {
        const inert: UndoEntry = {
            kind: 'action',
            id: 'cut clip',
            label: 'cut clip',
            timestamp: 0,
            source: 'manual',
            action: { type: 'togglePlayback' },
            inverseAction: null,
        };
        undoStore.set({ past: [entry('move clip'), inert], future: [] });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        expect(screen.getByText('move clip')).toBeInTheDocument();
        expect(screen.queryByText('cut clip')).not.toBeInTheDocument();
    });

    it('passes an error reporter that logs and notifies an Undo error when a past step fails', () => {
        const failure = new Error('past step failed');
        undoStore.set({ past: [entry('first'), entry('second')], future: [] });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);
        fireEvent.click(screen.getByText('first'));

        expect(moveHistoryToStep).toHaveBeenCalledWith('first', { onError: expect.any(Function) });
        const onError = vi.mocked(moveHistoryToStep).mock.calls[0]?.[1]?.onError;
        if (!onError) {
            throw new Error('Expected onError callback to be passed to moveHistoryToStep');
        }
        onError('undo', failure);

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Undo couldn't be applied. Check your project before continuing.",
            'error'
        );
        expect(logger.error).toHaveBeenCalledTimes(1);
        const logged = vi.mocked(logger.error).mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Undo failed');
        expect(logged.cause).toBe(failure);
    });

    it('passes an error reporter that logs and notifies a Redo error when a future step fails', () => {
        const failure = new Error('future step failed');
        undoStore.set({ past: [entry('first')], future: [entry('next')] });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);
        fireEvent.click(screen.getByText('next'));

        expect(moveHistoryToStep).toHaveBeenCalledWith('next', { onError: expect.any(Function) });
        const onError = vi.mocked(moveHistoryToStep).mock.calls[0]?.[1]?.onError;
        if (!onError) {
            throw new Error('Expected onError callback to be passed to moveHistoryToStep');
        }
        onError('redo', failure);

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            "Redo couldn't be applied. Check your project before continuing.",
            'error'
        );
        expect(logger.error).toHaveBeenCalledTimes(1);
        const logged = vi.mocked(logger.error).mock.calls[0]?.[0];
        if (!(logged instanceof Error)) {
            throw new TypeError('Expected logger.error to receive an Error instance');
        }
        expect(logged.message).toBe('Redo failed');
        expect(logged.cause).toBe(failure);
    });

    it('stays silent when the error reporter receives an already-reported conflict error', () => {
        const reportedConflict = new AppActionConflictError('reverseClip', 'Already shown.', { reported: true });
        undoStore.set({ past: [entry('first'), entry('second')], future: [] });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);
        fireEvent.click(screen.getByText('first'));

        const onError = vi.mocked(moveHistoryToStep).mock.calls[0]?.[1]?.onError;
        if (!onError) {
            throw new Error('Expected onError callback to be passed to moveHistoryToStep');
        }
        onError('undo', reportedConflict);

        expect(logger.error).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
