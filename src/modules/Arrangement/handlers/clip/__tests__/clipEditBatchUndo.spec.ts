import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    getMacroHandlers,
    redo,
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
import { midiStore } from '#/modules/MIDI/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { nudgeClip } from '../../../useCases/clipEditing/nudgeClip';
import { renameClip } from '../../../useCases/clipEditing/renameClip';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

const CLIP_ID = 'clip-a';

function seedMidiClip(overrides: Partial<Clip> = {}): void {
    const clip = ClipDummy.create({
        id: CLIP_ID,
        name: 'Intro',
        trackId: 'track-1',
        type: 'midi',
        startBeat: 0,
        endBeat: 8,
        audioOffsetBeats: 0,
        midiOffsetBeats: 0,
        ...overrides,
    });
    const track = TrackDummy.create({ id: 'track-1', name: 'Keys', kind: 'midi', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-left', pitch: 60, startBeat: 1, duration: 1, velocity: 80 },
                { id: 'note-right', pitch: 67, startBeat: 6, duration: 1, velocity: 100 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

const LOOP_LENGTH_BEATS = 4;

/** A looped MIDI clip (0 to 12, loop of four beats) holding one note at beat 1 and one at beat 3. */
function seedLoopedMidiClip(): void {
    seedMidiClip({ endBeat: 12, loopEnabled: true, loopLength: LOOP_LENGTH_BEATS });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-one', pitch: 60, startBeat: 1, duration: 1, velocity: 80 },
                { id: 'note-three', pitch: 64, startBeat: 3, duration: 1, velocity: 90 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function seedAudioClip(): void {
    const clip = ClipDummy.create({ id: CLIP_ID, name: 'Intro', trackId: 'track-1', startBeat: 0, endBeat: 8 });
    const track = TrackDummy.create({ id: 'track-1', name: 'Vox', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    flushAutomergeStorageWrites();
}

type ProjectState = { clips: Clip[]; notes: unknown };

function captureProject(): ProjectState {
    return structuredClone({
        clips: trackStore.value?.tracks[0]?.clips ?? [],
        notes: midiStore.value?.notesByClipId ?? {},
    });
}

function clipA(): Clip | undefined {
    return trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === CLIP_ID);
}

async function undoAll(count: number): Promise<void> {
    for (let step = 0; step < count; step += 1) {
        await undo();
    }
}

async function redoAll(count: number): Promise<void> {
    for (let step = 0; step < count; step += 1) {
        await redo();
    }
}

const PLAIN_OPTIONS = { source: 'prompt' } as const;
const ATOMIC_OPTIONS = { source: 'prompt', requireCompensation: true, groupId: 'clip-edit-batch' } as const;

type RoundTripOptions = {
    /** An atomic, grouped batch is undone and redone as one unit whose inverses replay through batch validation. */
    atomic?: boolean;
    /** The part of the state the redo is compared on. */
    redone?: (state: ProjectState) => unknown;
};

type RoundTripObservation = {
    status: string;
    entries: number;
    undoWarnings: unknown[];
    afterUndo: ProjectState;
    redoWarnings: unknown[];
    afterRedo: unknown;
};

type RoundTrip = { observed: RoundTripObservation; expected: RoundTripObservation };

/** Runs a batch, then undoes and redoes every entry it left, returning what was observed beside what must hold. */
async function runBatchRoundTrip(batch: AppAction[], options: RoundTripOptions = {}): Promise<RoundTrip> {
    const redone = options.redone ?? ((state: ProjectState) => state);
    const before = captureProject();
    const result = await executeAppActionBatch(batch, options.atomic ? ATOMIC_OPTIONS : PLAIN_OPTIONS);
    const after = captureProject();
    const entries = undoStore.value?.past.length ?? 0;
    const units = options.atomic ? 1 : batch.length;

    await undoAll(units);
    const undoWarnings = [...notifications];
    const afterUndo = captureProject();

    await redoAll(units);
    const redoWarnings = [...notifications];
    const afterRedo = redone(captureProject());

    return {
        observed: { status: result.status, entries, undoWarnings, afterUndo, redoWarnings, afterRedo },
        expected: {
            status: 'committed',
            entries: batch.length,
            undoWarnings: [],
            afterUndo: before,
            redoWarnings: [],
            afterRedo: redone(after),
        },
    };
}

const split: AppAction = { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 4 } };

/** The clip edits whose undo this change guards, as one batch member against the MIDI clip (0 to 8, split at 4). */
const midiEdits: Array<{ name: string; edit: AppAction }> = [
    { name: 'renameClip', edit: { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } } },
    { name: 'muteClip', edit: { type: 'muteClip', payload: { clipId: CLIP_ID, muted: true } } },
    { name: 'lockClip', edit: { type: 'lockClip', payload: { clipId: CLIP_ID, locked: true } } },
    { name: 'setClipColor', edit: { type: 'setClipColor', payload: { clipId: CLIP_ID, color: '#00ff00' } } },
    { name: 'nudgeClip', edit: { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1 } } },
    { name: 'trimClipEnd', edit: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 3 } } },
    { name: 'trimClipEnd past the split', edit: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } } },
    { name: 'trimClipStart', edit: { type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 1 } } },
    {
        name: 'slipClipContent',
        edit: { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'midi', offset: 1 } },
    },
];

describe('clip edits batched with actions the plan does not project', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip edit batch undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getMacroHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120, isPlaying: false, isRecording: false });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        takeLaneStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe.each(midiEdits)('$name after a split of the clip', ({ edit }) => {
        it('records an inverse, and undo then redo restore each end state with no warning', async () => {
            seedMidiClip();
            const { observed, expected } = await runBatchRoundTrip([split, edit]);
            expect(observed).toEqual(expected);
        });
    });

    // A trim of the end to beat 3 leaves no beat 4 to split at.
    describe.each(midiEdits.filter(({ name }) => name !== 'trimClipEnd'))(
        '$name before a split of the clip',
        ({ edit }) => {
            it('splits the edited clip, and undo then redo restore each end state with no warning', async () => {
                seedMidiClip();
                const { observed, expected } = await runBatchRoundTrip([edit, split]);
                expect(observed).toEqual(expected);
            });
        }
    );

    describe.each(midiEdits.filter(({ name }) => name !== 'trimClipEnd'))(
        '$name before a split of the clip in an atomic batch',
        ({ edit }) => {
            it('replays its grouped undo and redo through batch validation with no warning', async () => {
                seedMidiClip();
                const { observed, expected } = await runBatchRoundTrip([edit, split], { atomic: true });
                expect(observed).toEqual(expected);
            });
        }
    );

    describe('a start trim of a looped MIDI clip before a split of it', () => {
        const batchOf = (newStartBeat: number): AppAction[] => [
            { type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat } },
            { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 8 } },
        ];
        // A trim past one loop length wraps the offset and shifts the stored rows, which the plan does not carry.
        const SHIFTING_TRIM_START = 5;
        const NON_SHIFTING_TRIM_START = 2;

        it.each([
            {
                mode: 'atomic',
                options: ATOMIC_OPTIONS,
                status: 'rejected',
            },
            // Without compensation required, the split's own validation refuses the batch as a conflict.
            { mode: 'non-atomic', options: { source: 'prompt' }, status: 'conflicted' },
        ] as const)('refuses the $mode batch when the trim shifts the stored rows', async ({ options, status }) => {
            seedLoopedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(batchOf(SHIFTING_TRIM_START), options);

            expect(result.status).toBe(status);
            expect(captureProject()).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        it('commits and undoes exactly when the trim shifts no rows', async () => {
            seedLoopedMidiClip();
            const { observed, expected } = await runBatchRoundTrip(batchOf(NON_SHIFTING_TRIM_START), { atomic: true });
            expect(observed).toEqual(expected);
            expect(clipA()).toMatchObject({ startBeat: NON_SHIFTING_TRIM_START, endBeat: 8 });
        });
    });

    describe.each(midiEdits)('$name after a duplicate of the clip', ({ edit }) => {
        it('records an inverse, and undo then redo restore each end state with no warning', async () => {
            seedMidiClip();
            // A redone duplicate mints fresh note ids for its copy, so the redo is compared on the clips.
            const { observed, expected } = await runBatchRoundTrip(
                [{ type: 'duplicateClip', payload: { clipId: CLIP_ID } }, edit],
                { redone: (state) => state.clips }
            );
            expect(observed).toEqual(expected);
        });
    });

    it('fades an audio clip after a split of it and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            split,
            { type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
        ]);
        expect(observed).toEqual(expected);
    });

    it('splits an audio clip after a trim of its end and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 5 } },
            { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 3 } },
        ]);
        expect(observed).toEqual(expected);
        expect(clipA()).toMatchObject({ startBeat: 0, endBeat: 3 });
    });

    it('splits an audio clip after a fade of it and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            { type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
            split,
        ]);
        expect(observed).toEqual(expected);
    });

    describe('edits a peer makes are still refused', () => {
        it('refuses the undo of a rename after a peer renamed the clip', async () => {
            seedMidiClip();
            await executeAppActionBatch(
                [split, { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } }],
                { source: 'prompt' }
            );
            renameClip(CLIP_ID, 'Peer');

            await undo();

            expect(clipA()?.name).toBe('Peer');
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo of a nudge after a peer moved the clip start', async () => {
            seedMidiClip();
            await executeAppActionBatch(
                [
                    { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } },
                    { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1 } },
                ],
                { source: 'prompt' }
            );
            await undo();
            expect(clipA()?.startBeat).toBe(0);
            nudgeClip(CLIP_ID, 2);

            await redo();

            expect(clipA()?.startBeat).toBe(2);
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('refuses a split whose clip a peer edited before the batch validated', async () => {
            seedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(
                [{ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } }, split],
                {
                    source: 'prompt',
                    preExecutionValidation: () => {
                        renameClip(CLIP_ID, 'Peer');
                        return null;
                    },
                }
            );

            expect(result.status).toBe('conflicted');
            expect(captureProject()).toEqual({ ...before, clips: [{ ...before.clips[0], name: 'Peer' }] });
        });
    });
});
