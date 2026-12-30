import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { clearActionHistory, clearUndoHistory, redo, revertAction, undo } from '#/modules/Command/useCases';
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

/** The reply keeps its report, and the line follows it. */
function expectLineAfterReport(line: HTMLElement): void {
    const report = screen.getByText(/Executed:/);
    expect(report.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
        const undone = screen.getByRole('group', { name: 'Change undone' });
        expect(document.activeElement).toBe(undone);
        expect(fireEvent.keyDown(undone, { key: 'Backspace' })).toBe(false);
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
        expect(screen.getByRole('group', { name: 'Change applied' })).toBeInTheDocument();

        act(() => agentRunLifecycle.clear());

        await waitFor(() => expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument());
    });

    it('takes the line off when the open project changes identity', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        expect(screen.getByRole('group', { name: 'Change applied' })).toBeInTheDocument();

        await act(async () => {
            createCrdtDoc('another-document');
            await Promise.resolve();
        });

        await waitFor(() => expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument());
    });

    it('says a row revert changed the request from the history, with the report and no Undo', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        await revertHistoryRow(-1);

        const line = await screen.findByRole('group', { name: 'Change altered from history' });
        expect(within(line).getByText('Changed from the action history.')).toBeInTheDocument();
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
        expect(readTrack('track-keys')?.gain).toBe(1);
    });

    it('claims neither applied nor undone once an ordinary undo brings a reverted change back', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await revertHistoryRow(-1);

        await act(async () => {
            await undo();
        });

        expect(readTrack('track-keys')?.gain).toBeCloseTo(10 ** (-4.2 / 20));
        const line = screen.getByRole('group', { name: 'Change altered from history' });
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByText(/Undone/)).not.toBeInTheDocument();
        expectLineAfterReport(line);

        await act(async () => {
            await undo();
        });

        expect(await screen.findByRole('group', { name: 'Change undone' })).toBeInTheDocument();
    });

    it('says the same once any row of a request was reverted', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);

        await revertHistoryRow(-1);

        const line = await screen.findByRole('group', { name: 'Change altered from history' });
        expect(within(line).getByText('Changed from the action history.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(readTrack('track-bass')?.muted).toBe(false);
    });

    it('does not call a reverted change applied once the action history is cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await revertHistoryRow(-1);
        await screen.findByRole('group', { name: 'Change altered from history' });

        act(() => clearActionHistory());

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('Can no longer be undone here.')).toBeInTheDocument();
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it('cannot call a request applied once some of its history rows are gone', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);

        act(() => {
            const rows = actionHistoryStore.value?.entries ?? [];
            actionHistoryStore.set({ entries: rows.slice(1) });
        });

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it('keeps the report once the undo history lists fewer changes than the request made', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();

        act(() => {
            const past = undoHistoryStore.value?.past ?? [];
            undoHistoryStore.set({ past: past.slice(1), future: [] });
        });

        expect(await screen.findByText(/Executed:/)).toBeInTheDocument();
        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByTitle('Bass, Muted')).toBeInTheDocument();
    });

    it('keeps the report, then says the change can no longer be undone here', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearUndoHistory());

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('Can no longer be undone here.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it.each<[string, string, () => Promise<void>]>([
        ['the undo history drops it', 'Change no longer listed', async () => act(() => clearUndoHistory())],
        ['its history row is reverted', 'Change altered from history', () => revertHistoryRow(-1)],
    ])('keeps the focus the Undo key held on the line when %s', async (_cause, name, makeChange) => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' }).focus();

        await makeChange();

        const line = await screen.findByRole('group', { name });
        expect(document.activeElement).toBe(line);
        expect(fireEvent.keyDown(line, { key: 'Delete' })).toBe(false);
    });
});
