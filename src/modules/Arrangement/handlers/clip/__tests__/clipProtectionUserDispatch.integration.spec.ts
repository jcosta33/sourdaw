import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    getMacroHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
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
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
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
                name: 'Audio 1',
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
                name: 'Frozen Audio',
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
                name: 'MIDI 1',
                kind: 'midi',
                clips: [
                    ClipDummy.create({
                        id: 'head',
                        trackId: 'midi-1',
                        name: 'Head',
                        type: 'midi',
                        audioBufferId: undefined,
                        startBeat: 0,
                        endBeat: 4,
                    }),
                    ClipDummy.create({
                        id: 'tail',
                        trackId: 'midi-1',
                        name: 'Tail',
                        type: 'midi',
                        audioBufferId: undefined,
                        startBeat: 40,
                        endBeat: 48,
                        locked: true,
                        parentClipId: 'head',
                    }),
                ],
            }),
            TrackDummy.create({ id: 'frozen-midi', name: 'Frozen MIDI', kind: 'midi', frozen: true }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

const AGENT_PROTECTION_REFUSALS: readonly [string, AppAction, string][] = [
    [
        'remove a locked clip',
        { type: 'removeClip', payload: { clipId: 'locked' } },
        'Clip "Locked" on track "Audio 1" is locked',
    ],
    [
        'remove a clip on a frozen track',
        { type: 'removeClip', payload: { clipId: 'frozen-clip' } },
        'Track "Frozen Audio" is frozen',
    ],
    [
        'duplicate a clip on a frozen track',
        { type: 'duplicateClip', payload: { clipId: 'frozen-clip' } },
        'Track "Frozen Audio" is frozen',
    ],
    [
        'duplicate at a destination on a frozen track',
        {
            type: 'duplicateClipAt',
            payload: { clipId: 'verse', destinationTrackId: 'frozen-audio', startBeat: 16 },
        },
        'Track "Frozen Audio" is frozen',
    ],
    [
        'duplicate to the next bar on a frozen track',
        { type: 'duplicateClipToNextBar', payload: { clipId: 'frozen-clip' } },
        'Track "Frozen Audio" is frozen',
    ],
];

const USER_FROZEN_DUPLICATE_REFUSALS: readonly [string, AppAction, string][] = [
    [
        'duplicateClip',
        { type: 'duplicateClip', payload: { clipId: 'frozen-clip' } },
        'Duplicate clip was refused: Track "Frozen Audio" is frozen.',
    ],
    [
        'duplicateClipAt',
        {
            type: 'duplicateClipAt',
            payload: { clipId: 'verse', destinationTrackId: 'frozen-audio', startBeat: 16 },
        },
        'Duplicate clip at destination was refused: Track "Frozen Audio" is frozen.',
    ],
    [
        'duplicateClipToNextBar',
        { type: 'duplicateClipToNextBar', payload: { clipId: 'frozen-clip' } },
        'Duplicate clip to next bar was refused: Track "Frozen Audio" is frozen.',
    ],
];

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
        vi.stubGlobal('AudioBuffer', function () {
            return createFakeBuffer();
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip protection user dispatch');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getMacroHandlers());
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
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it.each([
        ['a locked clip', 'locked', 'Reverse clip was refused: Clip "Locked" on track "Audio 1" is locked.'],
        ['a clip on a frozen track', 'frozen-clip', 'Reverse clip was refused: Track "Frozen Audio" is frozen.'],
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

    it.each([
        [
            'Reverse locked',
            { type: 'reverseClip', payload: { clipId: 'locked' } },
            false,
            'Clip "Locked" on track "Audio 1" is locked',
        ],
        [
            'Reverse frozen',
            { type: 'reverseClip', payload: { clipId: 'frozen-clip' } },
            true,
            'Track "Frozen Audio" is frozen',
        ],
        [
            'Delete Time locked',
            { type: 'deleteTime', payload: { startBeat: 2, endBeat: 3 } },
            false,
            'Clip "Locked" on track "Audio 1" is locked',
        ],
        [
            'Delete Time frozen',
            { type: 'deleteTime', payload: { startBeat: 2, endBeat: 3 } },
            true,
            'Track "Frozen Audio" is frozen',
        ],
        [
            'Insert Time locked',
            { type: 'insertTime', payload: { atBeat: 2, durationBeats: 1 } },
            false,
            'Clip "Locked" on track "Audio 1" is locked',
        ],
        [
            'Insert Time frozen',
            { type: 'insertTime', payload: { atBeat: 2, durationBeats: 1 } },
            true,
            'Track "Frozen Audio" is frozen',
        ],
        [
            'Duplicate Time locked',
            { type: 'duplicateTimeRange', payload: { startBeat: 2, endBeat: 3 } },
            false,
            'Clip "Locked" on track "Audio 1" is locked',
        ],
        [
            'Duplicate Time frozen',
            { type: 'duplicateTimeRange', payload: { startBeat: 2, endBeat: 3 } },
            true,
            'Track "Frozen Audio" is frozen',
        ],
    ] as const)('refuses macro step %s without changing project or history', async (_name, action, frozen, reason) => {
        if (frozen) {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected track fixture');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    clips: track.clips.map((clip) => ({ ...clip, locked: false })),
                })),
            });
            flushAutomergeStorageWrites();
        }
        macroStore.set({
            macros: [{ id: 'protected-macro', name: 'Protected', actions: [action], createdAt: 0 }],
            recording: false,
            currentRecording: [],
        });
        const before = structuredClone(trackStore.value);
        const history = structuredClone(undoHistoryStore.value);

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: 'protected-macro' } });
        flushAutomergeStorageWrites();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason), 'warning');
        expect(trackStore.value).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('rolls back an earlier macro edit and preserves past and future on a protected step', async () => {
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'audio-1', name: 'Before' } });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'audio-1', name: 'Future' } });
        await undo();
        flushAutomergeStorageWrites();
        macroStore.set({
            macros: [
                {
                    id: 'rollback-macro',
                    name: 'Rollback',
                    actions: [
                        { type: 'renameTrack', payload: { trackId: 'midi-1', name: 'Changed' } },
                        { type: 'reverseClip', payload: { clipId: 'locked' } },
                    ],
                    createdAt: 0,
                },
            ],
            recording: false,
            currentRecording: [],
        });
        const before = structuredClone(trackStore.value);
        const history = structuredClone(undoHistoryStore.value);

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: 'rollback-macro' } });
        flushAutomergeStorageWrites();

        expect(trackStore.value).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('Clip "Locked" on track "Before" is locked'),
            'warning'
        );
    });

    it('reverses the freshly duplicated clip referenced by a later macro step', async () => {
        macroStore.set({
            macros: [
                {
                    id: 'remap-macro',
                    name: 'Duplicate and reverse',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'duplicateClipAt',
                            payload: {
                                clipId: 'verse',
                                destinationTrackId: 'audio-1',
                                startBeat: 12,
                                targetClipId: 'recorded-copy',
                            },
                        },
                        {
                            type: 'reverseClip',
                            payload: { clipId: 'recorded-copy', reversedBufferId: 'recorded-buffer' },
                        },
                    ],
                },
            ],
            recording: false,
            currentRecording: [],
        });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: 'remap-macro' } });

        const copy = trackStore.value?.tracks
            .find((track) => track.id === 'audio-1')
            ?.clips.find((clip) => clip.startBeat === 12);
        expect(copy?.id).not.toBe('recorded-copy');
        expect(copy?.name).toContain('(reversed)');
        expect(copy?.audioBufferId).toMatch(/^reversed-command-/);
        expect(copy?.audioBufferId).not.toBe('recorded-buffer');
        expect(copy?.audioBufferId).not.toBe('loaded');
        expect(readClip('verse')?.audioBufferId).toBe('loaded');
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('re-materializes a recorded Duplicate Time Range against the current project', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected track fixture');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks
                .filter((track) => track.id === 'audio-1')
                .map((track) => ({
                    ...track,
                    clips: track.clips.filter((clip) => clip.id === 'verse'),
                })),
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'duplicateTimeRange', payload: { startBeat: 0, endBeat: 4 } });
        const entry = undoHistoryStore.value?.past.at(-1);
        const recorded = entry?.kind === 'action' ? entry.action : undefined;
        const firstCopy = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id !== 'verse');
        if (recorded?.type !== 'duplicateTimeRange' || !firstCopy) {
            throw new Error('Expected a recorded time operation and copy');
        }
        expect(recorded.payload.replayPlan?.clips).toContainEqual(
            expect.objectContaining({ sourceClipId: 'verse', targetClipId: firstCopy.id })
        );

        await undo();
        macroStore.set({
            macros: [{ id: 'time-macro', name: 'Duplicate time', actions: [recorded], createdAt: 0 }],
            recording: false,
            currentRecording: [],
        });

        await executeUserAppAction({ type: 'playMacro', payload: { macroId: 'time-macro' } });

        const replayCopy = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id !== 'verse');
        const replayEntry = undoHistoryStore.value?.past.at(-1);
        const replayed = replayEntry?.kind === 'action' ? replayEntry.action : undefined;
        expect(replayCopy).toBeDefined();
        expect(replayCopy?.id).not.toBe(firstCopy.id);
        expect(replayCopy?.startBeat).toBe(4);
        expect(replayed?.type).toBe('duplicateTimeRange');
        if (replayed?.type !== 'duplicateTimeRange' || !replayCopy) {
            throw new Error('Expected a replayed time operation and copy');
        }
        expect(replayed.payload.replayPlan?.clips).toContainEqual(
            expect.objectContaining({ sourceClipId: 'verse', targetClipId: replayCopy.id })
        );
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('refuses Delete Time over a range with a locked clip after it, moving nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(readClip('tail')).toMatchObject({ startBeat: 40, endBeat: 48 });
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Delete time was refused: Clip "Tail" on track "MIDI 1" is locked and this edit would move it; unlock the clip first.',
            'warning'
        );
    });

    it.each([
        ['an empty Delete Time range', { type: 'deleteTime', payload: { startBeat: 8, endBeat: 8 } }],
        ['an inverted Duplicate Time Range', { type: 'duplicateTimeRange', payload: { startBeat: 16, endBeat: 8 } }],
        ['a zero-length Insert Time', { type: 'insertTime', payload: { atBeat: 8, durationBeats: 0 } }],
    ] as const)(
        'stays silent for %s before a locked clip, as no lock is judged for a request that writes nothing',
        async (_name, action) => {
            const before = JSON.stringify(trackStore.value?.tracks);

            await executeUserAppAction(action);

            expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
            expect(undoDepth()).toBe(0);
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    // Every other clip ends at or before beat 8 or after beat 48, so only the locked clip ending at beat 8
    // sits inside these edits and a declared beat taken from the far end of the request would miss it.
    it.each([
        ['Delete Time', { type: 'deleteTime', payload: { startBeat: 6, endBeat: 50 } }],
        ['Duplicate Time Range', { type: 'duplicateTimeRange', payload: { startBeat: 6, endBeat: 50 } }],
        ['Insert Time', { type: 'insertTime', payload: { atBeat: 6, durationBeats: 50 } }],
    ] as const)('refuses %s that reaches a locked clip ending inside it, naming the clip', async (_name, action) => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction(action);

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('Clip "Locked" on track "Audio 1" is locked'),
            'warning'
        );
    });

    it('refuses Detach of a linked instance whose clip is locked, naming the clip and leaving the link', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'detachPatternInstance', payload: { clipId: 'tail' } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(readClip('tail')).toMatchObject({ parentClipId: 'head', locked: true });
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('Clip "Tail" on track "MIDI 1" is locked'),
            'warning'
        );
    });

    it('refuses Create Pattern Instance onto a frozen track, naming the track and adding nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({
            type: 'createPatternInstance',
            payload: { sourceClipId: 'head', targetTrackId: 'frozen-midi', startBeat: 8 },
        });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(trackStore.value?.tracks.find((track) => track.id === 'frozen-midi')?.clips).toHaveLength(0);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('Track "Frozen MIDI" is frozen'),
            'warning'
        );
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

    it('refuses Insert Time before a locked clip, moving nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'insertTime', payload: { atBeat: 8, durationBeats: 4 } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
                'Clip "Tail" on track "MIDI 1" is locked and this edit would move it; unlock the clip first'
            ),
            'warning'
        );
    });

    it('refuses Duplicate Time Range over a locked clip, moving nothing', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        await executeUserAppAction({ type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } });

        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
                'Clip "Tail" on track "MIDI 1" is locked and this edit would move it; unlock the clip first'
            ),
            'warning'
        );
    });

    it('duplicates a locked clip from the menu, which the lock never prevented', async () => {
        await executeUserAppAction({ type: 'duplicateClip', payload: { clipId: 'locked' } });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(3);
        expect(undoDepth()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it.each([
        ['a locked clip', 'locked', 'Clip "Locked" on track "Audio 1" is locked'],
        ['a clip on a frozen track', 'frozen-clip', 'Track "Frozen Audio" is frozen'],
    ])(
        'refuses removing %s through a user dispatch, leaving the project and history unchanged',
        async (_name, clipId, refusal) => {
            const before = JSON.stringify(trackStore.value?.tracks);

            await executeUserAppAction({ type: 'removeClip', payload: { clipId } });

            expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
            expect(undoDepth()).toBe(0);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(`Remove clip was refused: ${refusal}.`, 'warning');
        }
    );

    it.each(USER_FROZEN_DUPLICATE_REFUSALS)(
        'refuses %s onto a frozen track through a user dispatch, adding nothing',
        async (_actionType, action, message) => {
            const before = JSON.stringify(trackStore.value?.tracks);

            await executeUserAppAction(action);

            expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
            expect(undoDepth()).toBe(0);
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'warning');
        }
    );

    it('still duplicates a locked clip to an open track at an explicit destination', async () => {
        await executeUserAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: 'locked', destinationTrackId: 'audio-1', startBeat: 20 },
        });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(3);
        expect(undoDepth()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it.each(AGENT_PROTECTION_REFUSALS)(
        'refuses to %s through direct agent dispatch, writing nothing',
        async (_name, action, refusal) => {
            const before = JSON.stringify(trackStore.value?.tracks);

            await expect(executeAppAction(action, { source: 'prompt' })).rejects.toMatchObject({
                name: 'AppActionConflictError',
                reason: refusal,
            });

            expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
            expect(undoDepth()).toBe(0);
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    it('still lets direct agent dispatch duplicate a locked clip', async () => {
        await executeAppAction({ type: 'duplicateClip', payload: { clipId: 'locked' } }, { source: 'prompt' });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(3);
        expect(undoDepth()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('refuses a multi-clip delete batch atomically and names every protected clip', async () => {
        const before = JSON.stringify(trackStore.value?.tracks);

        const result = await executeAppActionBatch(
            [
                { type: 'removeClip', payload: { clipId: 'verse' } },
                { type: 'removeClip', payload: { clipId: 'locked' } },
                { type: 'removeClip', payload: { clipId: 'frozen-clip' } },
            ],
            { source: 'prompt' }
        );

        expect(result).toMatchObject({
            status: 'conflicted',
            reason: expect.stringContaining('Clip "Locked" on track "Audio 1" is locked'),
        });
        const reason = 'reason' in result ? result.reason : '';
        expect(reason).toContain('Track "Frozen Audio" is frozen');
        expect(reason).toContain('Clip "Frozen" on track "Frozen Audio"');
        expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
        expect(undoDepth()).toBe(0);
    });

    it.each(AGENT_PROTECTION_REFUSALS.filter(([, action]) => action.type !== 'removeClip'))(
        'refuses to %s as a batch member, writing nothing',
        async (_name, action) => {
            const before = JSON.stringify(trackStore.value?.tracks);

            const result = await executeAppActionBatch([action], { source: 'prompt' });

            expect(result).toMatchObject({
                status: 'conflicted',
                reason: expect.stringContaining('Track "Frozen Audio" is frozen'),
            });
            expect(JSON.stringify(trackStore.value?.tracks)).toBe(before);
            expect(undoDepth()).toBe(0);
        }
    );

    it('still duplicates a locked clip in a batch', async () => {
        const result = await executeAppActionBatch([{ type: 'duplicateClip', payload: { clipId: 'locked' } }], {
            source: 'prompt',
        });

        expect(result).toMatchObject({ status: 'committed' });
        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(3);
    });

    it('keeps Duplicate of a clip that is gone the silent no-op it always was', async () => {
        await executeUserAppAction({ type: 'duplicateClip', payload: { clipId: 'gone' } });

        expect(trackStore.value?.tracks.find((track) => track.id === 'audio-1')?.clips).toHaveLength(2);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('names the freeze when Add Clip from the track menu targets a frozen track, adding nothing', async () => {
        await executeUserAppAction({
            type: 'addClip',
            payload: { trackId: 'frozen-audio', startBeat: 0, endBeat: 16, name: 'Clip 1', type: 'audio' },
        });

        expect(trackStore.value?.tracks.find((track) => track.id === 'frozen-audio')?.clips).toHaveLength(1);
        expect(undoDepth()).toBe(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Add clip was refused: Track "Frozen Audio" is frozen.',
            'warning'
        );
    });
});
