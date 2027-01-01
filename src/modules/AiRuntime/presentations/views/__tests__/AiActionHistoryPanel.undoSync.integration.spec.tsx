import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import {
    agentChangeComparisonStore,
    beginAgentChangeComparison,
    endAgentChangeComparison,
} from '../../../stores/agentChangeComparisonStore';
import { aiActionHistoryStore } from '../../../stores/aiActionHistoryStore';
import { recordAiActionGroup } from '../../../useCases/recordAiActionGroup';
import { AiActionHistoryPanel } from '../AiActionHistoryPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

describe('AiActionHistoryPanel undo sync integration', () => {
    let currentSnapValue = 0;

    beforeEach(() => {
        currentSnapValue = 0;
        resetCrdtProjectAuthority('AI history undo sync integration test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        act(() => {
            resetActionReplayAuthority();
        });
        clearUndoHistory();
        agentChangeComparisonStore.set({ active: null, lastEnded: null });
        aiActionHistoryStore.set({ groups: [], panelOpen: true });
        registerHandlerMap({
            setSnapValue: {
                undoable: true,
                execute: (action) => {
                    currentSnapValue = action.payload.value;
                },
                describe: (action) => ({
                    label: `Set snap ${action.payload.value}`,
                    inverseAction: { type: 'setSnapValue', payload: { value: currentSnapValue } },
                }),
            },
        });
    });

    afterEach(() => {
        clearHandlerRegistry();
        act(() => {
            resetActionReplayAuthority();
        });
        clearUndoHistory();
        aiActionHistoryStore.set({ groups: [], panelOpen: false });
        agentChangeComparisonStore.set({ active: null, lastEnded: null });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    async function recordAndApplyAiGroup(groupId: string, prompt: string, value: number): Promise<void> {
        recordAiActionGroup({
            prompt,
            groupId,
            actions: [{ kind: 'appAction', actionType: 'setSnapValue', label: `Set snap ${value}` }],
            executionKind: 'project',
        });
        await act(async () => {
            await executeAppAction({ type: 'setSnapValue', payload: { value } }, { source: 'ai', groupId });
        });
    }

    it('restores Undo button on toolbar redo after panel Undo even while group.reverted stays true', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Set snap via AI', 1);
        render(<AiActionHistoryPanel />);

        const undoButton = screen.getByRole('button', { name: 'Undo all changes from this AI action' });
        expect(screen.getByText('Set snap via AI').closest('.border-b')).not.toHaveClass('opacity-40');
        fireEvent.click(undoButton);

        await waitFor(() => expect(screen.getByText('undone')).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.getByText('Set snap via AI').closest('.border-b')).toHaveClass('opacity-40');
        expect(aiActionHistoryStore.value?.groups[0]?.reverted).toBe(true);
        expect(undoHistoryStore.value?.future.some((entry) => entry.groupId === 'ai-group-1')).toBe(true);

        await act(async () => {
            await redo();
        });

        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument()
        );
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Set snap via AI').closest('.border-b')).not.toHaveClass('opacity-40');
        expect(aiActionHistoryStore.value?.groups[0]?.reverted).toBe(true);
        expect(currentSnapValue).toBe(1);
    });

    it('syncs ordinary toolbar undo and redo with the AI group row', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Set snap via AI', 2);
        render(<AiActionHistoryPanel />);

        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.getByText('Set snap via AI').closest('.border-b')).not.toHaveClass('opacity-40');

        await act(async () => {
            await undo();
        });

        expect(screen.getByText('undone')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.getByText('Set snap via AI').closest('.border-b')).toHaveClass('opacity-40');
        expect(currentSnapValue).toBe(0);

        await act(async () => {
            await redo();
        });

        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Set snap via AI').closest('.border-b')).not.toHaveClass('opacity-40');
        expect(currentSnapValue).toBe(2);
    });

    it('shows neither Undo button nor "undone" when the group is no longer in undo history', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Cleared AI edit', 3);
        render(<AiActionHistoryPanel />);
        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();

        act(() => {
            clearUndoHistory();
        });

        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();

        await recordAndApplyAiGroup('ai-group-2', 'Overwritten future AI edit', 4);
        await act(async () => {
            await undo();
        });
        expect(screen.getByText('undone')).toBeInTheDocument();

        await act(async () => {
            await executeAppAction({ type: 'setSnapValue', payload: { value: 5 } }, { source: 'manual' });
        });

        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
    });

    it('shows neither Undo button nor "undone" for a reloaded saved group with reverted=false and empty undo history', () => {
        recordAiActionGroup({
            prompt: 'Reloaded AI edit',
            groupId: 'reloaded-group',
            actions: [{ kind: 'appAction', actionType: 'setSnapValue', label: 'Set snap 1' }],
            executionKind: 'project',
        });

        render(<AiActionHistoryPanel />);

        expect(screen.getByText('Reloaded AI edit')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
    });

    it('keeps Undo available and reverts an AI group that has newer changes on top of it in past', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Earlier AI edit', 1);
        await act(async () => {
            await executeAppAction({ type: 'setSnapValue', payload: { value: 4 } }, { source: 'manual' });
        });

        render(<AiActionHistoryPanel />);

        const undoButton = screen.getByRole('button', { name: 'Undo all changes from this AI action' });
        expect(undoButton).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();

        fireEvent.click(undoButton);

        await waitFor(() => expect(screen.getByText('undone')).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(undoHistoryStore.value?.past.some((entry) => entry.groupId === 'ai-group-1')).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future.some((entry) => entry.groupId === 'ai-group-1')).toBe(true);
    });

    it('keeps the group showing Undo and never "undone" while A/B comparison toggles through undo/redo', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Compared AI edit', 6);
        render(<AiActionHistoryPanel />);

        act(() => {
            beginAgentChangeComparison({ groupId: 'ai-group-1', measurement: 'web-master' });
        });

        await act(async () => {
            await undo();
        });

        expect(undoHistoryStore.value?.future.some((entry) => entry.groupId === 'ai-group-1')).toBe(true);
        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Compared AI edit').closest('.border-b')).not.toHaveClass('opacity-40');

        await act(async () => {
            await redo();
        });

        expect(undoHistoryStore.value?.past.some((entry) => entry.groupId === 'ai-group-1')).toBe(true);
        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Compared AI edit').closest('.border-b')).not.toHaveClass('opacity-40');

        act(() => {
            endAgentChangeComparison('user-ended');
        });

        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Compared AI edit').closest('.border-b')).not.toHaveClass('opacity-40');
    });

    it('updates row immediately from Undo button to dimmed "undone" if A/B comparison ends while group stays in future', async () => {
        await recordAndApplyAiGroup('ai-group-1', 'Left-on-A AI edit', 7);
        render(<AiActionHistoryPanel />);

        act(() => {
            beginAgentChangeComparison({ groupId: 'ai-group-1', measurement: 'web-master' });
        });

        await act(async () => {
            await undo();
        });

        expect(undoHistoryStore.value?.future.some((entry) => entry.groupId === 'ai-group-1')).toBe(true);
        expect(screen.getByRole('button', { name: 'Undo all changes from this AI action' })).toBeInTheDocument();
        expect(screen.queryByText('undone')).not.toBeInTheDocument();
        expect(screen.getByText('Left-on-A AI edit').closest('.border-b')).not.toHaveClass('opacity-40');

        act(() => {
            endAgentChangeComparison('left-on-a');
        });

        expect(screen.getByText('undone')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Undo all changes from this AI action' })).not.toBeInTheDocument();
        expect(screen.getByText('Left-on-A AI edit').closest('.border-b')).toHaveClass('opacity-40');
    });
});
