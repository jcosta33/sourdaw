import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { type ReadableStore } from '#/infra/store/types';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AppActionConflictError } from '../../../errors/AppActionExecutionError';
import { type UndoEntry, type UndoSource } from '../../../models/UndoEntry';
import { undoStore } from '../../../stores/undoStore';
import { UndoHistoryPanel } from '../UndoHistoryPanel';

const aiHistoryState = vi.hoisted(() => ({ panelOpen: false }));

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

vi.mock('#/modules/AiRuntime/stores', () => ({
    aiActionHistoryStore: {
        get value() {
            return aiHistoryState;
        },
    },
}));

vi.mock('#/modules/AiRuntime/useCases', () => ({
    toggleAiHistoryPanel: vi.fn(),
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
const { toggleAiHistoryPanel } = await import('#/modules/AiRuntime/useCases');
const { closeUndoHistory } = await import('#/modules/WorkspaceShell/useCases');
const { moveHistoryToStep } = await import('#/modules/Command/useCases/moveHistoryToStep');

function entry(id: string, groupId?: string, source: UndoSource = 'manual'): UndoEntry {
    const row: UndoEntry = {
        kind: 'callback',
        id,
        label: id,
        timestamp: 0,
        source,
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
        aiHistoryState.panelOpen = false;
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
        expect(screen.getByRole('region', { name: 'Undo history' })).toBeInTheDocument();
        expect(screen.getByText('Undo history')).toBeInTheDocument();
        expect(container.firstElementChild).toHaveClass('w-[300px]', 'top-[calc(100%+4px)]', '-left-px');
    });

    it('should render empty state when no history', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) => {
            if (store?.name === 'workspaceStore') {
                return { undoHistoryOpen: true };
            }
            return { pastSteps: [], futureSteps: [] };
        });

        render(<UndoHistoryPanel />);
        expect(screen.getByText('Nothing to undo yet')).toBeInTheDocument();
        expect(screen.getByText(/Your steps appear here as you work\./)).toBeInTheDocument();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Action history/i })).not.toBeInTheDocument();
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

    it('shows the playhead status and undone warning sentence only when future steps exist', () => {
        undoStore.set({ past: [entry('Set track gain')], future: [] });
        openPanelOverHistory();

        const first = render(<UndoHistoryPanel />);
        expect(screen.getByRole('status')).toHaveTextContent('You are here');
        expect(screen.queryByText(/Your next edit removes/i)).not.toBeInTheDocument();
        first.unmount();

        undoStore.set({ past: [entry('Set track gain')], future: [entry('Add marker')] });
        const second = render(<UndoHistoryPanel />);
        expect(screen.getByText('Your next edit removes the undone step.')).toBeInTheDocument();
        second.unmount();

        undoStore.set({
            past: [entry('Set track gain')],
            future: [entry('Add marker'), entry('Set track pan'), entry('Trim clip end')],
        });
        render(<UndoHistoryPanel />);
        expect(screen.getByText('Your next edit removes the 3 undone steps.')).toBeInTheDocument();
    });

    it('shows shortcut hints on adjacent steps and source tags on non-manual steps', () => {
        undoStore.set({
            past: [
                entry('Paste clip', undefined, 'prompt'),
                entry('Mute the shaker', undefined, 'voice'),
                entry('Widen the chords', undefined, 'ai'),
                entry('Set track gain', undefined, 'manual'),
            ],
            future: [entry('Add marker', undefined, 'manual'), entry('Trim clip end', undefined, 'ai')],
        });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        const appliedList = screen.getByRole('list', { name: 'Applied steps' });
        expect(within(appliedList).getByRole('button', { name: /^Set track gain/ })).toHaveTextContent('⌘Z');
        expect(within(appliedList).getByRole('button', { name: /^Widen the chords/ })).toHaveTextContent('Agent');
        expect(within(appliedList).getByRole('button', { name: /^Mute the shaker/ })).toHaveTextContent('Voice');
        expect(within(appliedList).getByRole('button', { name: /^Paste clip/ })).toHaveTextContent('Command');

        const undoneList = screen.getByRole('list', { name: 'Undone steps' });
        expect(within(undoneList).getByRole('button', { name: /^Add marker/ })).toHaveTextContent('⌘⇧Z');
        expect(within(undoneList).getByRole('button', { name: /^Trim clip end/ })).toHaveTextContent('Agent');
    });

    it('shows step counts when pointing at an older applied step or an undone step', () => {
        undoStore.set({
            past: [entry('Paste clip'), entry('Mute the shaker', undefined, 'voice'), entry('Set track gain')],
            future: [entry('Add marker'), entry('Set track pan'), entry('Trim clip end')],
        });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        const newestApplied = screen.getByRole('button', { name: /^Set track gain/ });
        fireEvent.mouseEnter(newestApplied);
        expect(newestApplied).toHaveTextContent('⌘Z');
        expect(newestApplied).not.toHaveTextContent(/Undo/i);
        fireEvent.mouseLeave(newestApplied);

        const olderApplied = screen.getByRole('button', { name: /^Paste clip/ });
        fireEvent.mouseEnter(olderApplied);
        expect(olderApplied).toHaveTextContent('Undo 2 steps');
        fireEvent.mouseLeave(olderApplied);
        expect(olderApplied).not.toHaveTextContent('Undo 2 steps');

        const secondApplied = screen.getByRole('button', { name: /^Mute the shaker/ });
        fireEvent.focus(secondApplied);
        expect(secondApplied).toHaveTextContent('Undo 1 step');
        fireEvent.blur(secondApplied);
        expect(secondApplied).toHaveTextContent('Voice');

        const nextUndone = screen.getByRole('button', { name: /^Add marker/ });
        fireEvent.mouseEnter(nextUndone);
        expect(nextUndone).toHaveTextContent('Redo 1 step');
        fireEvent.mouseLeave(nextUndone);
        expect(nextUndone).toHaveTextContent('⌘⇧Z');

        const furthestUndone = screen.getByRole('button', { name: /^Trim clip end/ });
        fireEvent.focus(furthestUndone);
        expect(furthestUndone).toHaveTextContent('Redo 3 steps');
    });

    it('opens Action history and closes Undo history from the footer button', () => {
        undoStore.set({ past: [entry('first')], future: [] });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);
        const footerButton = screen.getByRole('button', { name: /Take back a single change in Action history/i });

        fireEvent.click(footerButton);
        expect(toggleAiHistoryPanel).toHaveBeenCalledTimes(1);
        expect(closeUndoHistory).toHaveBeenCalledTimes(1);

        vi.clearAllMocks();
        aiHistoryState.panelOpen = true;

        fireEvent.click(footerButton);
        expect(toggleAiHistoryPanel).not.toHaveBeenCalled();
        expect(closeUndoHistory).toHaveBeenCalledTimes(1);
    });

    it('moves focus across undone and applied step buttons with ArrowDown and ArrowUp', () => {
        undoStore.set({
            past: [entry('Applied old'), entry('Applied new')],
            future: [entry('Undone next'), entry('Undone far')],
        });
        openPanelOverHistory();

        render(<UndoHistoryPanel />);

        const panel = screen.getByRole('region', { name: 'Undo history' });
        const stepA = screen.getByRole('button', { name: /^Undone far/ });
        const stepB = screen.getByRole('button', { name: /^Undone next/ });
        const stepC = screen.getByRole('button', { name: /^Applied new/ });
        const stepD = screen.getByRole('button', { name: /^Applied old/ });

        fireEvent.keyDown(panel, { key: 'ArrowDown' });
        expect(stepA).toHaveFocus();

        fireEvent.keyDown(stepA, { key: 'ArrowDown' });
        expect(stepB).toHaveFocus();

        fireEvent.keyDown(stepB, { key: 'ArrowDown' });
        expect(stepC).toHaveFocus();

        fireEvent.keyDown(stepC, { key: 'ArrowDown' });
        expect(stepD).toHaveFocus();

        fireEvent.keyDown(stepD, { key: 'ArrowUp' });
        expect(stepC).toHaveFocus();

        stepA.focus();
        fireEvent.keyDown(stepA, { key: 'ArrowUp' });
        expect(stepD).toHaveFocus();
    });

    it('stops Delete and Backspace from propagating to parent listeners', () => {
        undoStore.set({ past: [entry('first')], future: [] });
        openPanelOverHistory();
        const parentKeyDown = vi.fn();

        render(
            <div onKeyDown={parentKeyDown}>
                <UndoHistoryPanel />
            </div>
        );

        const stepButton = screen.getByRole('button', { name: /^first/ });
        fireEvent.keyDown(stepButton, { key: 'Delete' });
        fireEvent.keyDown(stepButton, { key: 'Backspace' });

        expect(parentKeyDown).not.toHaveBeenCalled();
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
