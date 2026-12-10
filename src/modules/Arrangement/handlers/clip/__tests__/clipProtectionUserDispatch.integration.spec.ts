import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeUserAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    hasForeignPendingProjectWrites,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { createTakeLane } from '../../../models/TakeLane';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const SAMPLE_RATE = 48_000;
const FRAMES = 96_000;

function createFakeBuffer(): AudioBuffer {
    const channel = Float32Array.from({ length: FRAMES }, (_, index) => index);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the reverse reads only these members
    return {
        length: FRAMES,
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        duration: FRAMES / SAMPLE_RATE,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function readClip(clipId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function undoDepth(): number {
    return undoHistoryStore.value?.past.length ?? 0;
}

/** What the clip context menu's Reverse item dispatches. */
function reverseFromMenu(clipId: string): Promise<void> {
    return executeUserAppAction({ type: 'reverseClip', payload: { clipId } });
}

/** What the clip context menu's Lock Clip item dispatches. */
function lockFromMenu(clipId: string): Promise<void> {
    return executeUserAppAction({ type: 'lockClip', payload: { clipId, locked: true } });
}

function seedProject(): void {
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
            TrackDummy.create({
                id: 'audio-1',
                kind: 'audio',
                clips: [
                    ClipDummy.create({
                        id: 'verse',
                        trackId: 'audio-1',
                        name: 'Verse',
                        audioBufferId: 'loaded',
                        startBeat: 0,
                        endBeat: 4,
                    }),
                    ClipDummy.create({
                        id: 'locked',
                        trackId: 'audio-1',
                        name: 'Locked',
                        audioBufferId: 'loaded',
                        startBeat: 4,
                        endBeat: 8,
                        locked: true,
                    }),
                ],
            }),
            TrackDummy.create({
                id: 'frozen-audio',
                kind: 'audio',
                frozen: true,
                clips: [
                    ClipDummy.create({
                        id: 'frozen-clip',
                        trackId: 'frozen-audio',
                        name: 'Frozen',
                        audioBufferId: 'loaded',
                        startBeat: 0,
                        endBeat: 4,
                    }),
                ],
            }),
            TrackDummy.create({
                id: 'midi-1',
                kind: 'midi',
                clips: [
                    ClipDummy.create({
                        id: 'head',
                        trackId: 'midi-1',
                        type: 'midi',
                        audioBufferId: undefined,
                        startBeat: 0,
                        endBeat: 4,
                    }),
                    ClipDummy.create({
                        id: 'tail',
                        trackId: 'midi-1',
                        type: 'midi',
                        audioBufferId: undefined,
                        startBeat: 40,
                        endBeat: 48,
                        locked: true,
                    }),
                ],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

describe('clip protection on the route the clip menu and palette dispatch through', () => {
    beforeEach(() => {
        Container.clear();
        vi.mocked(notifyUser).mockClear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        vi.stubGlobal(
            'OfflineAudioContext',
            class {
                createBuffer(): AudioBuffer {
                    return createFakeBuffer();
                }
            }
        );
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip protection user dispatch');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        fillActionDispatchRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        cacheAudioBuffer({ buffer: createFakeBuffer(), bufferId: 'loaded' });
        seedProject();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it.each([
        ['a locked clip', 'locked', 'Reverse clip was refused: Clip "locked" is locked.'],
        ['a clip on a frozen track', 'frozen-clip', 'Reverse clip was refused: Track "frozen-audio" is frozen.'],
    ])(
        'refuses Reverse on %s, leaving the clip, its buffer and the history unchanged',
        async (_name, clipId, message) => {
            const before = JSON.stringify(readClip(clipId));

            await reverseFromMenu(clipId);

            expect(JSON.stringify(readClip(clipId))).toBe(before);
            expect(readClip(clipId)?.audioBufferId).toBe('loaded');
            expect(undoDepth()).toBe(0);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'warning');
        }
    );

    it('refuses Delete Time over a range with a locked clip after it, moving nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(readClip('tail')).toMatchObject({ startBeat: 40, endBeat: 48 });
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('is locked'), 'warning');
    });

    it('still reverses an unlocked clip onto a fresh buffer with one undo entry', async () => {
        await reverseFromMenu('verse');

        expect(readClip('verse')).toMatchObject({ name: 'Verse (reversed)' });
        expect(readClip('verse')?.audioBufferId).toMatch(/^reversed-command-/);
        expect(undoDepth()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('undoes the lock first when the clip was reversed and then locked from the menu', async () => {
        await reverseFromMenu('verse');
        await lockFromMenu('verse');

        await undo();

        expect(readClip('verse')).toMatchObject({ name: 'Verse (reversed)', locked: false });
        expect(readClip('verse')?.audioBufferId).toMatch(/^reversed-command-/);
        expect(undoDepth()).toBe(1);

        await undo();

        expect(readClip('verse')).toMatchObject({ name: 'Verse', audioBufferId: 'loaded', locked: false });
        expect(undoDepth()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('undoes a reverse on a clip locked outside the local history, keeping the lock', async () => {
        await reverseFromMenu('verse');
        await executeAppAction({ type: 'lockClip', payload: { clipId: 'verse', locked: true } }, { skipUndo: true });
        expect(undoDepth()).toBe(1);

        await undo();

        expect(readClip('verse')).toMatchObject({ name: 'Verse', audioBufferId: 'loaded', locked: true });
        expect(undoDepth()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('keeps the delete refusal a pending write from another transaction always caused, and nothing more', async () => {
        // Deleting under another transaction's unpublished project write was refused before handler
        // validation reached single dispatches, with this generic warning and nothing written.
        const foreign = runWithAutomergeStorageTransaction(undefined, () => {
            takeLaneStore.set({ lanes: [createTakeLane('frozen-audio')] });
        });
        try {
            expect(hasForeignPendingProjectWrites()).toBe(true);

            await executeUserAppAction({ type: 'removeClip', payload: { clipId: 'verse' } });

            expect(readClip('verse')).toMatchObject({ id: 'verse', startBeat: 0, endBeat: 4 });
            expect(undoDepth()).toBe(0);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
                "Remove clip was refused because the project can't be changed right now.",
                'warning'
            );
        } finally {
            foreign.abort();
        }

        await executeUserAppAction({ type: 'removeClip', payload: { clipId: 'verse' } });

        expect(readClip('verse')).toBeUndefined();
        expect(undoDepth()).toBe(1);
    });

    it('names the missing clip when Delete arrives for a clip that is gone, changing nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'removeClip', payload: { clipId: 'gone' } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Remove clip was refused: Clip "gone" is not in the project.',
            'warning'
        );
    });

    it('duplicates a locked clip from the menu, which the lock never prevented', async () => {
        await executeUserAppAction({ type: 'duplicateClip', payload: { clipId: 'locked' } });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(3);
        expect(undoDepth()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('keeps Duplicate of a clip that is gone the silent no-op it always was', async () => {
        await executeUserAppAction({ type: 'duplicateClip', payload: { clipId: 'gone' } });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(2);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('names the missing source when duplicateClipAt arrives for a clip that is gone', async () => {
        await executeUserAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: 'gone', destinationTrackId: 'audio-1', startBeat: 16 },
        });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(2);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Duplicate clip at destination was refused: Clip "gone" is not in the project.',
            'warning'
        );
    });

    it('names the cause when Split at the playhead falls outside the selected clip, splitting nothing', async () => {
        // What split at the playhead dispatches for a selected audio clip (`splitClipWithUndo`).
        await executeUserAppAction({ type: 'splitClip', payload: { clipId: 'verse', beat: 12 } }, { source: 'manual' });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(2);
        expect(readClip('verse')?.endBeat).toBe(4);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Split clip was refused: Split point is outside clip "verse".',
            'warning'
        );
    });

    it('names the freeze when Add Clip from the track menu targets a frozen track, adding nothing', async () => {
        await executeUserAppAction({
            type: 'addClip',
            payload: { trackId: 'frozen-audio', startBeat: 0, endBeat: 16, name: 'Clip 1', type: 'audio' },
        });

        expect(trackStore.value?.tracks.find((track) => track.id === 'frozen-audio')?.clips).toHaveLength(1);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Add clip was refused: Track "frozen-audio" is frozen.',
            'warning'
        );
    });
});
