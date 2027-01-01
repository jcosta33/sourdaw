import { useSyncExternalStore } from 'react';

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type ReadableStore } from '#/infra/store/types';
import { undoHistoryStore } from '#/modules/Command/stores';

import { agentChangeComparisonStore } from '../../../stores/agentChangeComparisonStore';
import { AiActionHistoryPanel } from '../AiActionHistoryPanel';

type MockAiActionEntry = { kind: 'appAction'; actionType: string; label: string };

type MockAiActionGroup = {
    id: string;
    prompt: string;
    actions: MockAiActionEntry[];
    groupId: string;
    timestamp: number;
    reverted: boolean;
    executionKind?: 'project' | 'runtime';
};

type MockActionHistoryEntry = {
    id: string;
    label: string;
    actionKind: string;
    source: 'manual' | 'prompt' | 'voice' | 'ai';
    timestamp: number;
    reverted: boolean;
    groupId?: string;
    groupLabel?: string;
};

const module_mocks = vi.hoisted(() => ({
    use_store: vi.fn<(store: unknown, default_value: unknown) => unknown>(),
    ai_action_history_store: { name: 'aiActionHistoryStore' },
    action_history_store: { name: 'actionHistoryStore' },
    toggle_ai_history_panel: vi.fn<() => void>(),
    clear_ai_history: vi.fn<() => void>(),
    clear_action_history: vi.fn<() => void>(),
    revert_ai_action_group: vi.fn<() => void>(),
    get_action_replay_status: vi.fn<(entry_id: string) => { status: 'ready' | 'reconcile-mark' | 'unavailable' }>(
        () => ({ status: 'ready' })
    ),
    revert_action: vi.fn<
        (entry_id: string) => Promise<{ status: 'executed' | 'executed-unmarked' | 'reconciled' | 'unavailable' }>
    >(async () => ({ status: 'executed' })),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: module_mocks.use_store,
}));

// The panel gates on a selector over the open flag; read it through the spec's useStore fixture.
vi.mock('#/infra/store/useStoreSelector', async () => {
    const { useStore } = await import('#/infra/store/useStore');
    return {
        useStoreSelector: (store: ReadableStore<unknown>, selector: (state: unknown) => unknown) =>
            selector(useStore(store)),
    };
});

vi.mock('#/modules/AiRuntime/stores/aiActionHistoryStore', () => ({
    aiActionHistoryStore: module_mocks.ai_action_history_store,
    toggleAiHistoryPanel: module_mocks.toggle_ai_history_panel,
    clearAiHistory: module_mocks.clear_ai_history,
}));

vi.mock('#/modules/CrdtDocument/stores', () => ({
    actionHistoryStore: module_mocks.action_history_store,
}));

vi.mock('#/modules/AiRuntime/useCases/aiHistoryActions', () => ({
    revertAiActionGroup: module_mocks.revert_ai_action_group,
}));

vi.mock('#/modules/Command/useCases', () => ({
    clearActionHistory: module_mocks.clear_action_history,
    executeUserAppAction: vi.fn(),
    getActionReplayStatus: module_mocks.get_action_replay_status,
    revertAction: module_mocks.revert_action,
}));

const mock_ai_state: { groups: MockAiActionGroup[]; panelOpen: boolean } = {
    groups: [],
    panelOpen: true,
};
const mock_history_state: { entries: MockActionHistoryEntry[] } = { entries: [] };
const mock_undo_history_state: { past: { groupId?: string }[]; future: { groupId?: string }[] } = {
    past: [],
    future: [],
};
const mock_comparison_state: { active: { groupId: string } | null; lastEnded: null } = {
    active: null,
    lastEnded: null,
};

// The panel's list follows its stores, not its parent, so a fixture change must notify it.
const fixture_listeners = new Set<() => void>();
let fixture_version = 0;
const subscribe_to_fixture = (listener: () => void): (() => void) => {
    fixture_listeners.add(listener);
    return () => fixture_listeners.delete(listener);
};
const notify_fixture_changed = (): void => {
    fixture_version += 1;
    for (const listener of fixture_listeners) {
        listener();
    }
};

module_mocks.use_store.mockImplementation((store: unknown, default_value: unknown) => {
    useSyncExternalStore(subscribe_to_fixture, () => fixture_version);
    if (store === module_mocks.ai_action_history_store) {
        return mock_ai_state;
    }
    if (store === module_mocks.action_history_store) {
        return mock_history_state;
    }
    if (store === undoHistoryStore) {
        return mock_undo_history_state;
    }
    if (store === agentChangeComparisonStore) {
        return mock_comparison_state;
    }
    return default_value;
});

describe('AiActionHistoryPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mock_ai_state.groups = [];
        mock_ai_state.panelOpen = true;
        mock_history_state.entries = [];
        mock_undo_history_state.past = [];
        mock_undo_history_state.future = [];
        mock_comparison_state.active = null;
        mock_comparison_state.lastEnded = null;
        module_mocks.get_action_replay_status.mockReturnValue({ status: 'ready' });
        module_mocks.revert_action.mockResolvedValue({ status: 'executed' });
    });

    it('should render without crashing when panel is open', () => {
        const { container } = render(<AiActionHistoryPanel />);
        expect(container.firstChild).toBeTruthy();
        expect(container.firstChild).toHaveAttribute('data-bottom-right-window');
    });

    it('should return null when panel is closed', () => {
        mock_ai_state.panelOpen = false;
        const { container } = render(<AiActionHistoryPanel />);
        expect(container.firstChild).toBeNull();
    });

    it('should render "Action History" title', () => {
        render(<AiActionHistoryPanel />);
        expect(screen.getByText('Action History')).toBeInTheDocument();
    });

    it('should render empty state when no actions', () => {
        render(<AiActionHistoryPanel />);
        expect(screen.getByText('No actions yet')).toBeInTheDocument();
        expect(screen.getByText('Changes you make will appear here.')).toBeInTheDocument();
    });

    it('should render AI action groups', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Test prompt',
                actions: [
                    { kind: 'appAction', actionType: 'track.add', label: 'Action 1' },
                    { kind: 'appAction', actionType: 'clip.add', label: 'Action 2' },
                ],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
            },
        ];
        render(<AiActionHistoryPanel />);
        expect(screen.getByText('Test prompt')).toBeInTheDocument();
    });

    it('supports undoing AI action groups and expanding action details with accessible controls', () => {
        const group: MockAiActionGroup = {
            id: 'g1',
            prompt: 'Create tracks',
            actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
            groupId: 'group-1',
            timestamp: Date.now(),
            reverted: false,
        };
        mock_ai_state.groups = [group];
        mock_undo_history_state.past = [{ groupId: 'group-1' }];
        render(<AiActionHistoryPanel />);

        const undoButton = screen.getByRole('button', { name: 'Undo all changes from this AI action' });
        expect(undoButton).toBeInTheDocument();
        fireEvent.click(undoButton);
        expect(module_mocks.revert_ai_action_group).toHaveBeenCalledWith(group);

        const expandButton = screen.getByRole('button', { name: 'Expand action details' });
        expect(expandButton).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(expandButton);

        const collapseButton = screen.getByRole('button', { name: 'Collapse action details' });
        expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
    });

    it('labels runtime execution receipts without offering Undo', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Play',
                actions: [{ kind: 'appAction', actionType: 'setPlayback', label: 'Start playback' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
                executionKind: 'runtime',
            },
        ];

        render(<AiActionHistoryPanel />);

        expect(screen.getByText(/1 runtime command/)).toBeInTheDocument();
        expect(screen.getByText('runtime')).toBeInTheDocument();
        expect(screen.queryByTitle('Undo all changes from this AI action')).not.toBeInTheDocument();
    });

    it('renders "undone" and no Undo button when group is in future even when group.reverted is false', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Create tracks',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
            },
        ];
        mock_undo_history_state.future = [{ groupId: 'group-1' }];

        render(<AiActionHistoryPanel />);

        expect(screen.getByText('undone')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.getByText('Create tracks').closest('.border-b')).toHaveClass('opacity-40');
    });

    it('renders Undo button and no "undone" when group is in past even when group.reverted is true', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Create tracks',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: true,
            },
        ];
        mock_undo_history_state.past = [{ groupId: 'group-1' }];

        render(<AiActionHistoryPanel />);

        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Create tracks').closest('.border-b')).not.toHaveClass('opacity-40');
    });

    it('renders neither Undo button nor "undone" and is not dimmed when group is absent from both past and future', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Saved group after reload',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
            },
            {
                id: 'g2',
                prompt: 'Reverted group evicted from history',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 2' }],
                groupId: 'group-2',
                timestamp: Date.now(),
                reverted: true,
            },
        ];

        render(<AiActionHistoryPanel />);

        expect(screen.getByText('Saved group after reload').closest('.border-b')).not.toHaveClass('opacity-40');
        expect(screen.getByText('Reverted group evicted from history').closest('.border-b')).not.toHaveClass(
            'opacity-40'
        );
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
    });

    it('keeps Undo button and does not render "undone" during active A/B comparison while entries are in future', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Auditioned AI group',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
            },
        ];
        mock_undo_history_state.future = [{ groupId: 'group-1' }];
        mock_comparison_state.active = { groupId: 'group-1' };

        render(<AiActionHistoryPanel />);

        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Auditioned AI group').closest('.border-b')).not.toHaveClass('opacity-40');
    });

    it('should render user actions', () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'User action',
                actionKind: 'workspace.select',
                timestamp: Date.now(),
                reverted: false,
                source: 'manual',
            },
        ];
        render(<AiActionHistoryPanel />);
        expect(screen.getByText('User action')).toBeInTheDocument();
    });

    it('should call toggleAiHistoryPanel when close button is clicked', () => {
        render(<AiActionHistoryPanel />);
        const closeButton = screen.getByLabelText('Close action history');
        fireEvent.click(closeButton);
        expect(module_mocks.toggle_ai_history_panel).toHaveBeenCalled();
    });

    it('should clear AI and CrdtDocument action history when clear history is clicked', () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'User action',
                actionKind: 'workspace.select',
                timestamp: Date.now(),
                reverted: false,
                source: 'manual',
            },
        ];

        render(<AiActionHistoryPanel />);
        fireEvent.click(screen.getByLabelText('Clear action history'));

        expect(module_mocks.clear_ai_history).toHaveBeenCalledTimes(1);
        expect(module_mocks.clear_action_history).toHaveBeenCalledTimes(1);
        expect(module_mocks.clear_action_history.mock.invocationCallOrder[0]).toBeLessThan(
            module_mocks.clear_ai_history.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
        );
    });

    it('should preserve AI display rows and surface failure when authoritative history scrub fails', () => {
        mock_ai_state.groups = [
            {
                id: 'g1',
                prompt: 'Keep this row',
                actions: [{ kind: 'appAction', actionType: 'track.add', label: 'Action 1' }],
                groupId: 'group-1',
                timestamp: Date.now(),
                reverted: false,
            },
        ];
        module_mocks.clear_action_history.mockImplementation(() => {
            throw new Error('target scrub failed');
        });
        render(<AiActionHistoryPanel />);

        fireEvent.click(screen.getByLabelText('Clear action history'));

        expect(module_mocks.clear_ai_history).not.toHaveBeenCalled();
        expect(screen.getByText('Keep this row')).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('Clear history failed: target scrub failed');
    });

    it('should label mark-only reconciliation as a history retry', () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'User action',
                actionKind: 'workspace.select',
                timestamp: Date.now(),
                reverted: false,
                source: 'manual',
            },
        ];
        module_mocks.get_action_replay_status.mockReturnValue({ status: 'reconcile-mark' });

        render(<AiActionHistoryPanel />);

        expect(screen.getByText('History update pending')).toBeInTheDocument();
        expect(screen.getByLabelText('Retry history update')).toBeInTheDocument();
    });

    it('should render the reconciled result without executing the inverse label again', async () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'User action',
                actionKind: 'workspace.select',
                timestamp: Date.now(),
                reverted: false,
                source: 'manual',
            },
        ];
        module_mocks.get_action_replay_status.mockReturnValue({ status: 'reconcile-mark' });
        module_mocks.revert_action.mockResolvedValue({ status: 'reconciled' });
        render(<AiActionHistoryPanel />);

        fireEvent.click(screen.getByLabelText('Retry history update'));

        await waitFor(() => expect(screen.getByText('History repaired')).toBeInTheDocument());
        expect(module_mocks.revert_action).toHaveBeenCalledWith('e1');
    });

    it('should surface replay rejection in the action row', async () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'User action',
                actionKind: 'workspace.select',
                timestamp: Date.now(),
                reverted: false,
                source: 'manual',
            },
        ];
        module_mocks.revert_action.mockRejectedValue(new Error('history write failed'));
        render(<AiActionHistoryPanel />);

        fireEvent.click(screen.getByLabelText('Revert this change'));

        await waitFor(() => expect(screen.getByText('Revert failed: history write failed')).toBeInTheDocument());
    });

    it('should warn when the inverse applied after its metadata row was replaced', async () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'Original action',
                actionKind: 'workspace.select',
                timestamp: 10,
                reverted: false,
                source: 'manual',
            },
        ];
        module_mocks.revert_action.mockResolvedValue({ status: 'executed-unmarked' });
        render(<AiActionHistoryPanel />);

        fireEvent.click(screen.getByLabelText('Revert this change'));

        await waitFor(() => expect(screen.getByText('Change applied, but history row changed')).toBeInTheDocument());
        expect(screen.queryByText('Reverted')).not.toBeInTheDocument();
    });

    it('should reset row-local replay status when immutable metadata changes at the same ID', async () => {
        mock_history_state.entries = [
            {
                id: 'e1',
                label: 'Original action',
                actionKind: 'workspace.select',
                timestamp: 10,
                reverted: false,
                source: 'manual',
            },
        ];
        render(<AiActionHistoryPanel />);
        fireEvent.click(screen.getByLabelText('Revert this change'));
        await waitFor(() => expect(screen.getByText('Reverted')).toBeInTheDocument());

        mock_history_state.entries = [{ ...mock_history_state.entries[0]!, label: 'Peer replacement' }];
        act(notify_fixture_changed);

        expect(screen.getByText('Peer replacement')).toBeInTheDocument();
        expect(screen.queryByText('Reverted')).not.toBeInTheDocument();
    });
});
