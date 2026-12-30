import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { clearActionHistory, clearUndoHistory, redo, revertAction } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import { createCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { clearAiHistory } from '../../../../stores/aiActionHistoryStore';
import { agentRunLifecycle } from '../../../../useCases/agentRunLifecycle';

import {
    applyInChat,
    muteBass,
    notificationEventBus,
    readTrack,
    setUpChangeLineThread,
    tearDownChangeLineThread,
    ThreadHarness,
    turnDownKeys,
} from './changeLineThreadFixture';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
    resolveToasterPadBinding: () => null,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: () => [],
}));

/** Reverts one row of the action history, as its own button in the history panel does. */
async function revertHistoryRow(index: number): Promise<void> {
    const row = actionHistoryStore.value?.entries.at(index);
    if (!row) {
        throw new Error('Expected an action history row');
    }
    let status = '';
    await act(async () => {
        ({ status } = await revertAction(row.id));
    });
    expect(status).toBe('executed');
}

describe('chat change line after the change is applied', () => {
    beforeEach(setUpChangeLineThread);
    afterEach(tearDownChangeLineThread);

    it('takes the change back once, and the line turns to Undone and keeps the focus', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        const undoKey = screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' });
        notificationEventBus.emit.mockClear();

        undoKey.focus();
        fireEvent.click(undoKey);
        expect(undoKey).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(undoKey);

        expect(await screen.findByText('Undone, your song is as it was')).toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Change undone' }));
        expect(readTrack('track-keys')?.gain).toBe(1);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notificationEventBus.emit).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(screen.queryByTitle(/Keys, Volume/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
        const request = screen.getByText('Request 1').closest('[class*="flex-col"]');
        expect(request?.nextElementSibling).toHaveAttribute('data-change-state', 'undone');
    });

    it('takes back only the change of the line whose Undo is clicked', async () => {
        await applyInChat([turnDownKeys]);
        await applyInChat([muteBass]);
        render(<ThreadHarness />);

        fireEvent.click(screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' }));

        expect(await screen.findByRole('group', { name: 'Change undone' })).toBeInTheDocument();
        const applied = screen.getByRole('group', { name: 'Change applied' });
        expect(within(applied).getByRole('button', { name: 'Undo Bass, Muted' })).toBeInTheDocument();
        expect(readTrack('track-keys')?.gain).toBe(1);
        expect(readTrack('track-bass')?.muted).toBe(true);
    });

    it('brings the applied line and a working Undo back when the change is redone', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        fireEvent.click(screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' }));
        await screen.findByRole('group', { name: 'Change undone' });

        await act(async () => {
            await redo();
        });
        fireEvent.click(await screen.findByRole('button', { name: 'Undo Keys, Volume −4.2 dB' }));

        expect(await screen.findByRole('group', { name: 'Change undone' })).toBeInTheDocument();
        expect(readTrack('track-keys')?.gain).toBe(1);
    });

    it('follows a track renamed after the line was drawn', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks');
            }
            const tracks = state.tracks.map((track) =>
                track.id === 'track-keys' ? { ...track, name: 'Strings' } : track
            );
            trackStore.set({ ...state, tracks });
        });

        expect(await screen.findByRole('button', { name: 'Undo Strings, Volume −4.2 dB' })).toBeInTheDocument();
    });

    it('takes the Undo off the line when the AI history is cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearAiHistory());

        await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument());
        expect(screen.getByRole('group', { name: 'Change applied' })).toBeInTheDocument();
    });

    it('takes the line off when the runs are cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => agentRunLifecycle.clear());

        await waitFor(() => expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument());
    });

    it('takes the line off when the open project changes identity', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        await act(async () => {
            createCrdtDoc('another-document');
            await Promise.resolve();
        });

        await waitFor(() => expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument());
    });

    it('says a change reverted from its history row is reverted, and offers no Undo', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        await revertHistoryRow(-1);

        const line = await screen.findByRole('group', { name: 'Change reverted' });
        expect(within(line).getByText('Reverted in the action history.')).toBeInTheDocument();
        expect(within(line).queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
        expect(readTrack('track-keys')?.gain).toBe(1);

        act(() => clearUndoHistory());

        expect(await screen.findByRole('group', { name: 'Change no longer listed' })).toBeInTheDocument();
    });

    it('does not call a reverted change applied once the action history is cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await revertHistoryRow(-1);
        await screen.findByRole('group', { name: 'Change reverted' });

        act(() => clearActionHistory());

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('No longer in the history.')).toBeInTheDocument();
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('says a request is partly reverted while some of its changes still stand', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);

        await revertHistoryRow(-1);

        const line = await screen.findByRole('group', { name: 'Change partly reverted' });
        expect(within(line).getByText('Partly reverted in the action history.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(readTrack('track-bass')?.muted).toBe(false);
    });

    it('keeps the report, then says the history no longer lists the change', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearUndoHistory());

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('No longer in the history.')).toBeInTheDocument();
        const report = screen.getByText(/Executed:/);
        expect(report.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
    });
});
