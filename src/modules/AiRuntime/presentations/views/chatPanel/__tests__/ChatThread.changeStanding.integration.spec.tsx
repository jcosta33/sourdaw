import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { commitSendLevel, createTrack, soloTrackExclusive } from '#/modules/Arrangement/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    clearActionHistory,
    clearUndoHistory,
    executeUserAppAction,
    redo,
    revertAction,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import { createCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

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
    setTrackOutput: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    getTrackStrip: vi.fn(),
    removeTrackStrip: vi.fn(),
    removeBusStrip: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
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

const CHANGED_SINCE = "Changed since, so it can't be undone here.";
const CANNOT_UNDO_HERE = "Can't be undone from here.";
const LOWER_SEND: AppAction = {
    type: 'setSend',
    payload: { trackId: 'track-keys', busId: 'bus-verb', level: 0.5, expectedLevel: 0.8, expectedPreFader: false },
};

/** Takes a track or bus out as its delete command does. */
async function deleteTrack(trackId: string): Promise<void> {
    await act(async () => {
        await executeUserAppAction({ type: 'removeTrack', payload: { trackId } });
    });
    expect(readTrack(trackId)).toBeUndefined();
}

/** The master fader let go at a new level, dispatched as the mixer's master strip dispatches it. */
async function moveMasterByHand(gain: number): Promise<void> {
    const expectedPercent = transportStore.value?.masterGain;
    await act(async () => {
        await executeUserAppAction({ type: 'setMasterGain', payload: { gain, expectedPercent } });
    });
    expect(transportStore.value?.masterGain).toBe(gain * 100);
}

/** A reverb bus with the keys already sending to it. */
function sendKeysToBus(level: number): void {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected tracks');
    }
    const bus = createTrack({ id: 'bus-verb', name: 'Verb', kind: 'bus' });
    const tracks = state.tracks.map((track) =>
        track.id === 'track-keys' ? { ...track, sends: [{ busId: bus.id, level, preFader: false }] } : track
    );
    trackStore.set({ ...state, tracks: [...tracks, bus] });
}

/** The mixer's send slider let go at a new level. */
async function moveSendByHand(level: number): Promise<void> {
    await act(async () => {
        await commitSendLevel('track-keys', 'bus-verb', level);
    });
    expect(readTrack('track-keys')?.sends[0]?.level).toBe(level);
}

/** The mute key of a mixer strip pressed by hand: it writes the track and leaves the undo history alone. */
async function pressMuteByHand(trackId: string): Promise<void> {
    const muted = readTrack(trackId)?.muted === true;
    await act(async () => {
        await executeUserAppAction(
            { type: 'muteTrack', payload: { trackId, muted: !muted, expectedMuted: muted } },
            { skipUndo: true }
        );
    });
    expect(readTrack(trackId)?.muted).toBe(!muted);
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

        expect(await screen.findByText('Undone')).toBeInTheDocument();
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

    it('keeps saying Undone, with no report, after a later edit and a cleared AI history', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        fireEvent.click(screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' }));
        await screen.findByRole('group', { name: 'Change undone' });

        await moveMasterByHand(0.6);
        expect(undoHistoryStore.value?.future).toEqual([]);
        act(() => clearAiHistory());

        const line = screen.getByRole('group', { name: 'Change undone' });
        expect(within(line).getByText('Undone')).toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
    });

    it.each<[string, AppAction, string]>([
        ['its track', turnDownKeys, 'track-keys'],
        ['the bus of its send', LOWER_SEND, 'bus-verb'],
    ])('keeps the report off an undone change once %s is deleted', async (_target, action, deletedId) => {
        sendKeysToBus(0.8);
        await applyInChat([action]);
        render(<ThreadHarness />);
        await act(async () => {
            await undo();
        });
        expect(screen.getByText('Undone')).toBeInTheDocument();

        await deleteTrack(deletedId);

        const line = screen.getByRole('group', { name: 'Change undone' });
        expect(within(line).getByText('Undone')).toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
    });

    it('keeps the report off an undone request one of whose commands changed nothing', async () => {
        await applyInChat([
            { type: 'muteTrack', payload: { trackId: 'track-drums', muted: true, expectedMuted: true } },
            turnDownKeys,
        ]);
        render(<ThreadHarness />);
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();

        await act(async () => {
            await undo();
        });

        expect(screen.getByRole('group', { name: 'Change undone' })).toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
    });

    it('says Undone for a change undone and dropped while no thread was on screen', async () => {
        await applyInChat([turnDownKeys]);
        await act(async () => {
            await undo();
        });
        await moveMasterByHand(0.6);
        expect(undoHistoryStore.value?.future).toEqual([]);

        render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change undone' });
        expect(within(line).getByText('Undone')).toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
    });

    it('does not say Undone once the undo history is reset under an undone change', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await act(async () => {
            await undo();
        });
        expect(screen.getByText('Undone')).toBeInTheDocument();

        act(() => clearUndoHistory());

        expect(screen.getByRole('group', { name: 'Change no longer listed' })).toBeInTheDocument();
        expect(screen.queryByText('Undone')).not.toBeInTheDocument();
    });

    it('takes Undone back when the undo history is reset after a later edit dropped the change', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await act(async () => {
            await undo();
        });
        await moveMasterByHand(0.6);
        expect(screen.getByText('Undone')).toBeInTheDocument();

        act(() => clearUndoHistory());

        expect(screen.getByRole('group', { name: 'Change no longer listed' })).toBeInTheDocument();
        expect(screen.queryByText('Undone')).not.toBeInTheDocument();
    });

    it('stays applied through an undo, a redo and a later edit', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        await act(async () => {
            await undo();
        });
        await act(async () => {
            await redo();
        });
        await moveMasterByHand(0.6);

        expect(screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' })).toBeInTheDocument();
        expect(screen.queryByText('Undone')).not.toBeInTheDocument();
    });

    it.each<[string, () => Promise<void>]>([
        ['a later edit', () => moveMasterByHand(0.6)],
        ['the undo history is cleared', async () => act(() => clearUndoHistory())],
    ])('does not say Undone for a partly undone change after %s', async (_cause, drop) => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);
        act(() => {
            const past = undoHistoryStore.value?.past ?? [];
            undoHistoryStore.set({ past: past.slice(0, 1), future: past.slice(1) });
        });

        await drop();

        expect(undoHistoryStore.value?.future).toEqual([]);
        expect(screen.getByRole('group', { name: 'Change no longer listed' })).toBeInTheDocument();
        expect(screen.queryByText('Undone')).not.toBeInTheDocument();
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

    it('takes the Undo off a fader change a later request moved, until that request is undone', async () => {
        const gain = 10 ** (-4.2 / 20);
        await applyInChat([turnDownKeys]);
        await applyInChat([
            { type: 'setTrackGain', payload: { trackId: 'track-keys', gain: 10 ** (-8 / 20), expectedGain: gain } },
        ]);
        render(<ThreadHarness />);

        const first = screen.getAllByRole('group', { name: 'Change applied' })[0]!;
        expect(within(first).getByText('Applied')).toBeInTheDocument();
        expect(within(first).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(first).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Undo Keys, Volume −8.0 dB' }));

        expect(await screen.findByRole('button', { name: 'Undo Keys, Volume −4.2 dB' })).toBeInTheDocument();
        expect(screen.queryByText(CHANGED_SINCE)).not.toBeInTheDocument();
        expect(readTrack('track-keys')?.gain).toBe(gain);
    });

    it('takes the Undo off an applied mute pressed again by hand, and gives it back with the value', async () => {
        await applyInChat([muteBass]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });

        await pressMuteByHand('track-bass');

        expect(within(line).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(line).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();

        await pressMuteByHand('track-bass');

        expect(within(line).getByRole('button', { name: 'Undo Bass, Muted' })).toBeInTheDocument();
        expect(within(line).queryByText(CHANGED_SINCE)).not.toBeInTheDocument();
    });

    it('takes the Undo off an applied solo while an exclusive solo sits on another track', async () => {
        await applyInChat([
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
        ]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });

        act(() => soloTrackExclusive('track-lead'));

        expect(within(line).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(line).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();

        act(() => soloTrackExclusive('track-bass'));

        expect(within(line).getByRole('button', { name: 'Undo Bass, Soloed' })).toBeInTheDocument();
    });

    it('states the level a master change left, and leaves out the report that says no more', async () => {
        await applyInChat([{ type: 'setMasterGain', payload: { gain: 0.5 } }]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });

        expect(within(line).getByTitle('Master, Volume −6.0 dB')).toBeInTheDocument();
        expect(within(line).getByRole('button', { name: 'Undo Master, Volume −6.0 dB' })).toBeInTheDocument();
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
    });

    it('takes the Undo off a master level moved after the request, and gives it back with the value', async () => {
        await applyInChat([{ type: 'setMasterGain', payload: { gain: 0.5 } }]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });

        await moveMasterByHand(0.6);

        expect(within(line).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(line).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();

        await moveMasterByHand(0.5);

        expect(within(line).getByRole('button', { name: /^Undo/ })).toBeInTheDocument();
        expect(within(line).queryByText(CHANGED_SINCE)).not.toBeInTheDocument();
    });

    it('draws no line under a request that clears every solo, which the history records alone', async () => {
        await applyInChat([{ type: 'clearSolos' }]);
        render(<ThreadHarness />);

        expect(readTrack('track-drums')?.soloed).toBe(false);
        expect(undoHistoryStore.value?.past.map((entry) => entry.groupId)).toEqual([undefined]);
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
        expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument();
    });

    it('takes the Undo off an applied solo once every solo is cleared', async () => {
        await applyInChat([
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
        ]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByRole('button', { name: 'Undo Bass, Soloed' })).toBeInTheDocument();

        await act(async () => {
            await executeUserAppAction({ type: 'clearSolos' });
        });

        expect(readTrack('track-bass')?.soloed).toBe(false);
        expect(within(line).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(line).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
    });

    it('takes the Undo off an applied send level moved by hand, and gives it back with the value', async () => {
        sendKeysToBus(0.8);
        await applyInChat([LOWER_SEND]);
        render(<ThreadHarness />);
        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByRole('button', { name: /^Undo/ })).toBeInTheDocument();

        await moveSendByHand(0.6);

        expect(within(line).getByText(CHANGED_SINCE)).toBeInTheDocument();
        expect(within(line).queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();

        await moveSendByHand(0.5);

        expect(within(line).getByRole('button', { name: /^Undo/ })).toBeInTheDocument();
        expect(within(line).queryByText(CHANGED_SINCE)).not.toBeInTheDocument();
    });

    it('draws no line under a reply whose one command the history records without a group', async () => {
        await applyInChat([{ type: 'addMarker', payload: { beat: 16, name: 'Drop' } }]);
        render(<ThreadHarness />);

        expect(undoHistoryStore.value?.past.map((entry) => entry.groupId)).toEqual([undefined]);
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
        expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument();

        await act(async () => {
            await undo();
        });

        expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument();
    });

    it('draws no line under a lone command once both histories are cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => {
            clearActionHistory();
            clearUndoHistory();
        });

        await waitFor(() => expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument());
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('says the request cannot be undone from here while its entries sit in both undo stacks', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);

        act(() => {
            const past = undoHistoryStore.value?.past ?? [];
            undoHistoryStore.set({ past: past.slice(0, 1), future: past.slice(1) });
        });

        const line = await screen.findByRole('group', { name: 'Change not undoable here' });
        expect(within(line).getByText(CANNOT_UNDO_HERE)).toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it('keeps the report of an undone change the line never stated', async () => {
        await applyInChat([{ type: 'setTempo', payload: { bpm: 128 } }]);
        render(<ThreadHarness />);

        fireEvent.click(screen.getByRole('button', { name: 'Undo Set tempo to 128 BPM' }));

        expect(await screen.findByRole('group', { name: 'Change undone' })).toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
    });

    it('takes the Undo off the line when the AI history is cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearAiHistory());

        await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument());
        const line = screen.getByRole('group', { name: 'Change not undoable here' });
        expect(within(line).getByText(CANNOT_UNDO_HERE)).toBeInTheDocument();
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expectLineAfterReport(line);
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
        expect(screen.queryByText(/Undone/)).not.toBeInTheDocument();
        expect(readTrack('track-bass')?.muted).toBe(false);
    });

    it('does not call a reverted change applied once the action history is cleared', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        await revertHistoryRow(-1);
        await screen.findByRole('group', { name: 'Change altered from history' });

        act(() => clearActionHistory());

        const line = await screen.findByRole('group', { name: 'Change not undoable here' });
        expect(within(line).getByText(CANNOT_UNDO_HERE)).toBeInTheDocument();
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

        const line = await screen.findByRole('group', { name: 'Change not undoable here' });
        expect(within(line).getByText(CANNOT_UNDO_HERE)).toBeInTheDocument();
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it('offers no Undo once the undo history lists fewer changes than the request made', async () => {
        await applyInChat([turnDownKeys, muteBass]);
        render(<ThreadHarness />);
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();

        act(() => {
            const past = undoHistoryStore.value?.past ?? [];
            undoHistoryStore.set({ past: past.slice(1), future: [] });
        });

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(screen.queryByText('Applied')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expectLineAfterReport(line);
    });

    it('keeps the report, then says the change is no longer in the undo history', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearUndoHistory());

        const line = await screen.findByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('No longer in the undo history.')).toBeInTheDocument();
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
