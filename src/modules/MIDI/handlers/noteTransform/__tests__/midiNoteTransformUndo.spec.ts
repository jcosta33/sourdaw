import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type MidiNote } from '../../../models/MidiNote';
import { midiStore } from '../../../stores/midiStore';
import { copyMidiArticulationsToNotes } from '../../../transformers/copyMidiArticulationsToNotes';
import { humanizeMidiNotes } from '../../../transformers/humanizeMidiNotes';
import { mapMidiVelocitiesByCurve } from '../../../transformers/mapMidiVelocitiesByCurve';
import { scaleMidiVelocities } from '../../../transformers/scaleMidiVelocities';
import { setMidiVelocities } from '../../../transformers/setMidiVelocities';
import { transposeMidiNotes } from '../../../transformers/transposeMidiNotes';
import { getMidiNoteTransformHandlers } from '../../../useCases/getMidiNoteTransformHandlers';
import { projectShortMidiOverlapRemoval } from '../../../useCases/midiNoteTransforms/projectShortMidiOverlapRemoval';
import { handleHumanizeNotes } from '../handleHumanizeNotes';
import { handleInvertNotes } from '../handleInvertNotes';
import { handleQuantizeNoteLengths } from '../handleQuantizeNoteLengths';
import { handleQuantizeNotes } from '../handleQuantizeNotes';
import { handleRestoreMidiClipNotes } from '../handleRestoreMidiClipNotes';
import { handleRetrogradeNotes } from '../handleRetrogradeNotes';
import { handleScaleAllVelocities } from '../handleScaleAllVelocities';
import { handleSetAllVelocities } from '../handleSetAllVelocities';
import { handleTransposeNotes } from '../handleTransposeNotes';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

const CLIP_ID = 'clip-1';
const TRACK_ID = 'track-1';

function note(id: string, pitch: number, startBeat: number, overrides: Partial<MidiNote> = {}): MidiNote {
    return {
        id,
        pitch,
        startBeat,
        duration: 0.375,
        velocity: 93,
        probability: 81,
        pressure: 0.45,
        slide: -0.1,
        pitchBend: 1_024,
        pitchBendRangeSemitones: 12,
        channel: 3,
        ...overrides,
    };
}

function atomicNote(id: 'a' | 'b', pitch: number, startBeat: number, overrides: Partial<MidiNote> = {}): MidiNote {
    return note(id, pitch, startBeat, {
        duration: id === 'a' ? 0.5 : 0.75,
        velocity: id === 'a' ? 80 : 101,
        ...overrides,
    });
}

function seedNotes(notes: MidiNote[]): MidiNote[] {
    const snapshot = structuredClone(notes);
    midiStore.set({
        notesByClipId: { [CLIP_ID]: structuredClone(snapshot) },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    return snapshot;
}

function resetMidiClipTopology(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: TRACK_ID, kind: 'midi', name: 'MIDI' })],
    });
    if (
        addClip({
            id: CLIP_ID,
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 4,
            name: 'MIDI clip',
            type: 'midi',
        }) === null
    ) {
        throw new Error('Expected MIDI clip fixture');
    }
}

describe('note expression through undo and redo', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        clearUndoHistory();
        resetMidiClipTopology();
    });

    it('keeps a note without a bend or pressure apart from one storing zeros', async () => {
        const base = { startBeat: 0, duration: 0.5, velocity: 90 };
        seedNotes([
            { ...base, id: 'absent', pitch: 60 },
            { ...base, id: 'zero', pitch: 62, pressure: 0, pitchBend: 0 },
        ]);
        const notes = () => midiStore.value?.notesByClipId[CLIP_ID];
        const expectDistinct = () => {
            const absent = notes()?.find((candidate) => candidate.id === 'absent');
            expect(absent).not.toHaveProperty('pitchBend');
            expect(absent).not.toHaveProperty('pressure');
            expect(notes()?.find((candidate) => candidate.id === 'zero')).toMatchObject({ pitchBend: 0, pressure: 0 });
        };

        await executeAppAction({ type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 2 } });
        expectDistinct();
        await undo();
        expect(notes()?.map((candidate) => candidate.pitch)).toEqual([60, 62]);
        expectDistinct();
        await redo();
        expectDistinct();
    });
});

type InvalidMidiTarget = 'missing' | 'wrong-kind' | 'frozen' | 'locked' | 'ambiguous';

const invalidMidiTargets: readonly InvalidMidiTarget[] = ['missing', 'wrong-kind', 'frozen', 'locked', 'ambiguous'];

function setInvalidMidiTarget(invalidTarget: InvalidMidiTarget): void {
    const track = trackStore.value!.tracks[0]!;
    const clip = track.clips[0]!;
    if (invalidTarget === 'missing') {
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        return;
    }
    if (invalidTarget === 'wrong-kind') {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [{ ...track, clips: [{ ...clip, type: 'audio' }] }],
        });
        return;
    }
    if (invalidTarget === 'frozen') {
        setTrackStoreState({ ...defaultTrackState, tracks: [{ ...track, frozen: true }] });
        return;
    }
    if (invalidTarget === 'locked') {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [{ ...track, clips: [{ ...clip, locked: true }] }],
        });
        return;
    }
    const duplicateTrack = createTrack({ id: 'track-duplicate', kind: 'midi', name: 'Duplicate MIDI' });
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [track, { ...duplicateTrack, clips: [{ ...clip, trackId: duplicateTrack.id }] }],
    });
}

function duplicateMidiClip(location: 'same-track' | 'different-track'): void {
    const track = trackStore.value!.tracks[0]!;
    const clip = track.clips[0]!;
    if (location === 'same-track') {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [{ ...track, clips: [...track.clips, structuredClone(clip)] }],
        });
        return;
    }
    const duplicateTrack = createTrack({ id: 'track-duplicate', kind: 'midi', name: 'Duplicate MIDI' });
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [track, { ...duplicateTrack, clips: [{ ...clip, trackId: duplicateTrack.id }] }],
    });
}

function currentNotes(): MidiNote[] {
    return midiStore.value?.notesByClipId[CLIP_ID] ?? [];
}

function requireRestoreAction(
    action: AppAction | null | undefined
): Extract<AppAction, { type: 'restoreMidiClipNotes' }> {
    if (action?.type !== 'restoreMidiClipNotes') {
        throw new Error('Expected restoreMidiClipNotes inverse');
    }
    return action;
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
});

describe('MIDI note transform handlers', () => {
    beforeEach(() => {
        resetMidiClipTopology();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    it('quantize captures complete state, restores it exactly, and redoes deterministically', () => {
        const before = seedNotes([note('a', 60, 0.11), note('b', 64, 0.3)]);
        const action = {
            type: 'quantizeNotes' as const,
            payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 0.5, swing: 0.1 },
        };
        const providerAction = structuredClone(action);

        const description = handleQuantizeNotes.describe(action);
        const inverse = requireRestoreAction(description.inverseAction);
        const replay = requireRestoreAction(description.redoAction);

        expect(handleQuantizeNotes.execute(action)).toEqual({ status: 'written' });
        const expectedPostState = structuredClone(currentNotes());
        expect(inverse.payload.expectedNotes).toEqual(expectedPostState);
        expect(inverse.payload.notes).toEqual(before);
        expect(replay.payload.expectedNotes).toEqual(before);
        expect(replay.payload.notes).toEqual(expectedPostState);

        expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'written' });
        expect(currentNotes()).toEqual(before);

        expect(handleQuantizeNotes.execute(action)).toEqual({ status: 'written' });
        expect(currentNotes()).toEqual(expectedPostState);
        expect(action).toEqual(providerAction);
        expect(action.payload).not.toHaveProperty('notes');
        expect(action.payload).not.toHaveProperty('expectedNotes');
    });

    it('transpose restores clamped pitches exactly and redoes deterministically', () => {
        const before = seedNotes([note('low', 3, 0), note('high', 125, 0.5)]);
        const action = { type: 'transposeNotes' as const, payload: { clipId: CLIP_ID, semitones: 8 } };
        const providerAction = structuredClone(action);

        const description = handleTransposeNotes.describe(action);
        const inverse = requireRestoreAction(description.inverseAction);

        expect(handleTransposeNotes.execute(action)).toEqual({ status: 'written' });
        const expectedPostState = structuredClone(currentNotes());
        expect(expectedPostState.map((candidate) => candidate.pitch)).toEqual([11, 127]);
        expect(inverse.payload.expectedNotes).toEqual(expectedPostState);

        expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'written' });
        expect(currentNotes()).toEqual(before);

        expect(handleTransposeNotes.execute(action)).toEqual({ status: 'written' });
        expect(currentNotes()).toEqual(expectedPostState);
        expect(action).toEqual(providerAction);
    });

    it('gives every deterministic whole-clip transform exact snapshot undo and redo', () => {
        const transforms = [
            {
                label: 'Invert notes',
                describe: () => handleInvertNotes.describe({ type: 'invertNotes', payload: { clipId: CLIP_ID } }),
                execute: () => handleInvertNotes.execute({ type: 'invertNotes', payload: { clipId: CLIP_ID } }),
            },
            {
                label: 'Retrograde notes',
                describe: () =>
                    handleRetrogradeNotes.describe({ type: 'retrogradeNotes', payload: { clipId: CLIP_ID } }),
                execute: () => handleRetrogradeNotes.execute({ type: 'retrogradeNotes', payload: { clipId: CLIP_ID } }),
            },
            {
                label: 'Quantize note lengths',
                describe: () =>
                    handleQuantizeNoteLengths.describe({
                        type: 'quantizeNoteLengths',
                        payload: { clipId: CLIP_ID, gridSize: 0.25 },
                    }),
                execute: () =>
                    handleQuantizeNoteLengths.execute({
                        type: 'quantizeNoteLengths',
                        payload: { clipId: CLIP_ID, gridSize: 0.25 },
                    }),
            },
            {
                label: 'Scale velocities ×0.5',
                describe: () =>
                    handleScaleAllVelocities.describe({
                        type: 'scaleAllVelocities',
                        payload: { clipId: CLIP_ID, factor: 0.5 },
                    }),
                execute: () =>
                    handleScaleAllVelocities.execute({
                        type: 'scaleAllVelocities',
                        payload: { clipId: CLIP_ID, factor: 0.5 },
                    }),
            },
            {
                label: 'Set all velocities to 64',
                describe: () =>
                    handleSetAllVelocities.describe({
                        type: 'setAllVelocities',
                        payload: { clipId: CLIP_ID, velocity: 64 },
                    }),
                execute: () =>
                    handleSetAllVelocities.execute({
                        type: 'setAllVelocities',
                        payload: { clipId: CLIP_ID, velocity: 64 },
                    }),
            },
        ];

        for (const transform of transforms) {
            const before = seedNotes([note('a', 60, 0.11), note('b', 67, 0.62)]);
            const description = transform.describe();
            const inverse = requireRestoreAction(description.inverseAction);
            const replay = requireRestoreAction(description.redoAction);

            expect(description.label).toBe(transform.label);
            expect(transform.execute()).toEqual({ status: 'written' });
            const transformed = structuredClone(currentNotes());
            expect(transformed).not.toEqual(before);
            const noteTransformReplayGuard = {
                trackId: TRACK_ID,
                expectedTrackFrozen: false as const,
                expectedClipLocked: false as const,
            };
            expect(inverse.payload).toEqual({
                clipId: CLIP_ID,
                notes: before,
                expectedNotes: transformed,
                noteTransformReplayGuard,
            });
            expect(replay.payload).toEqual({
                clipId: CLIP_ID,
                notes: transformed,
                expectedNotes: before,
                noteTransformReplayGuard,
            });

            expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'written' });
            expect(currentNotes()).toEqual(before);
            expect(handleRestoreMidiClipNotes.execute(replay)).toEqual({ status: 'written' });
            expect(currentNotes()).toEqual(transformed);
        }
    });

    it('rejects a stale inverse without overwriting later note edits', () => {
        seedNotes([note('a', 60, 0.11)]);
        const action = { type: 'quantizeNotes' as const, payload: { clipId: CLIP_ID, gridSize: 0.25 } };
        const inverse = requireRestoreAction(handleQuantizeNotes.describe(action).inverseAction);
        expect(handleQuantizeNotes.execute(action)).toEqual({ status: 'written' });

        const laterNote = note('later', 72, 1.25);
        const state = midiStore.value;
        if (!state) {
            throw new Error('Expected MIDI state');
        }
        midiStore.set({
            ...state,
            notesByClipId: { ...state.notesByClipId, [CLIP_ID]: [...currentNotes(), laterNote] },
        });

        expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'conflict' });
        expect(currentNotes()).toContainEqual(laterNote);
    });

    it('reports missing and unchanged transforms as no-ops', () => {
        expect(
            handleQuantizeNotes.isNoop?.({
                type: 'quantizeNotes',
                payload: { clipId: 'missing', gridSize: 0.25 },
            })
        ).toBe(true);
        expect(
            handleTransposeNotes.isNoop?.({
                type: 'transposeNotes',
                payload: { clipId: 'missing', semitones: 12 },
            })
        ).toBe(true);

        seedNotes([note('grid-aligned', 127, 0.5)]);
        expect(
            handleQuantizeNotes.isNoop?.({
                type: 'quantizeNotes',
                payload: { clipId: CLIP_ID, gridSize: 0.25 },
            })
        ).toBe(true);
        expect(
            handleTransposeNotes.isNoop?.({
                type: 'transposeNotes',
                payload: { clipId: CLIP_ID, semitones: 12 },
            })
        ).toBe(true);
    });

    it('returns no-write when a restore is already applied and conflicts when its clip disappeared', () => {
        const before = seedNotes([note('a', 60, 0.11)]);
        const inverse = requireRestoreAction(
            handleTransposeNotes.describe({
                type: 'transposeNotes',
                payload: { clipId: CLIP_ID, semitones: 12 },
            }).inverseAction
        );

        expect(currentNotes()).toEqual(before);
        expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'no-write' });

        const state = midiStore.value;
        if (!state) {
            throw new Error('Expected MIDI state');
        }
        midiStore.set({ ...state, notesByClipId: {} });
        expect(handleRestoreMidiClipNotes.execute(inverse)).toEqual({ status: 'conflict' });
    });
});

describe('MIDI note transforms through AppAction execution', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetMidiClipTopology();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        configureAutomergeStoragePort(null);
    });

    it('commits quantize through executeAppAction and round-trips exact state through undo and redo', async () => {
        const before = seedNotes([note('a', 60, 0.11), note('b', 64, 0.47)]);

        await executeAppAction({
            type: 'quantizeNotes',
            payload: { clipId: CLIP_ID, gridSize: 0.25 },
        });

        const transformed = structuredClone(currentNotes());
        expect(transformed).not.toEqual(before);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.past[0]?.label).toBe('Quantize notes');

        await undo();

        expect(currentNotes()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications).toEqual([]);

        await redo();

        expect(currentNotes()).toEqual(transformed);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual([]);
    });

    const atomicTransformCases = [
        {
            name: 'quantize notes',
            label: 'Quantize notes',
            action: { type: 'quantizeNotes', payload: { clipId: CLIP_ID, gridSize: 0.25 } } as const,
            expectedNotes: [atomicNote('a', 60, 0.25), atomicNote('b', 67, 1.25)],
        },
        {
            name: 'transpose notes',
            label: 'Transpose +5 semitones',
            action: { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 5 } } as const,
            expectedNotes: [atomicNote('a', 65, 0.125), atomicNote('b', 72, 1.25)],
        },
        {
            name: 'invert notes',
            label: 'Invert notes',
            action: { type: 'invertNotes', payload: { clipId: CLIP_ID } } as const,
            expectedNotes: [atomicNote('a', 67, 0.125), atomicNote('b', 60, 1.25)],
        },
        {
            name: 'retrograde notes',
            label: 'Retrograde notes',
            action: { type: 'retrogradeNotes', payload: { clipId: CLIP_ID } } as const,
            expectedNotes: [atomicNote('a', 60, 1.5), atomicNote('b', 67, 0.125)],
        },
        {
            name: 'quantize note lengths',
            label: 'Quantize note lengths',
            action: { type: 'quantizeNoteLengths', payload: { clipId: CLIP_ID, gridSize: 0.5 } } as const,
            expectedNotes: [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25, { duration: 1 })],
        },
        {
            name: 'scale velocities',
            label: 'Scale velocities ×0.5',
            action: { type: 'scaleAllVelocities', payload: { clipId: CLIP_ID, factor: 0.5 } } as const,
            expectedNotes: [atomicNote('a', 60, 0.125, { velocity: 40 }), atomicNote('b', 67, 1.25, { velocity: 51 })],
        },
        {
            name: 'scale velocities by curve',
            label: 'Scale velocities (compress)',
            action: {
                type: 'scaleVelocities',
                payload: { clipId: CLIP_ID, curve: 'compress', minVelocity: 10, maxVelocity: 110 },
            } as const,
            expectedNotes: [atomicNote('a', 60, 0.125, { velocity: 40 }), atomicNote('b', 67, 1.25, { velocity: 80 })],
        },
        {
            name: 'set velocities',
            label: 'Set all velocities to 96',
            action: { type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } } as const,
            expectedNotes: [atomicNote('a', 60, 0.125, { velocity: 96 }), atomicNote('b', 67, 1.25, { velocity: 96 })],
        },
        {
            name: 'humanize notes with a fixed seed',
            label: 'Humanize notes',
            action: {
                type: 'humanizeNotes',
                payload: { clipId: CLIP_ID, amount: 0.4, velocityAmount: 0.5, seed: 42 },
            } as const,
            expectedNotes: [
                atomicNote('a', 60, 0.13511037519201635, { velocity: 80 }),
                atomicNote('b', 67, 1.285246579349041, { velocity: 102 }),
            ],
        },
    ];

    it.each(atomicTransformCases)('$name commits atomically and preserves exact undo and redo', async (testCase) => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        const result = await executeAppActionBatch([structuredClone(testCase.action)], {
            groupId: `atomic-${testCase.action.type}`,
            groupLabel: testCase.label,
            requireCompensation: true,
        });

        expect(result).toMatchObject({
            status: 'committed',
            actions: [{ action: { type: testCase.action.type } }],
        });
        expect(currentNotes()).toEqual(testCase.expectedNotes);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.past[0]?.label).toBe(testCase.label);
        expect(undoStore.value?.future).toEqual([]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();
        expect(currentNotes()).toEqual(testCase.expectedNotes);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toEqual([]);
    });

    it.each([
        {
            name: 'a scale followed by a humanize',
            actions: [
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
                { type: 'humanizeNotes', payload: { clipId: CLIP_ID, amount: 1, seed: 17 } },
            ],
        },
        {
            name: 'two scales',
            actions: [
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'expand' } },
            ],
        },
    ] satisfies Array<{ name: string; actions: AppAction[] }>)(
        'undoes $name on one clip in one step to the notes before the batch',
        async ({ actions }) => {
            const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
            seedNotes(before);

            const result = await executeAppActionBatch(structuredClone(actions), {
                groupId: 'chained-velocity-edits',
                groupLabel: 'Chained velocity edits',
            });

            expect(result).toMatchObject({ status: 'committed' });
            const after = currentNotes();
            expect(after).not.toEqual(before);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(currentNotes()).toEqual(before);
            expect(undoStore.value?.past).toEqual([]);

            await redo();
            expect(currentNotes()).toEqual(after);
        }
    );

    it.each(
        atomicTransformCases.flatMap((testCase) =>
            invalidMidiTargets.map((invalidTarget) => ({
                ...testCase,
                invalidTarget,
            }))
        )
    )(
        'refuses $name atomically against a $invalidTarget target with its clip reason before notes or undo change',
        async (testCase) => {
            const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
            seedNotes(before);
            setInvalidMidiTarget(testCase.invalidTarget);

            const result = await executeAppActionBatch([structuredClone(testCase.action)], {
                requireCompensation: true,
            });

            expect(result).toEqual({
                status: 'rejected',
                reason: `Action conflicts with current project state: ${testCase.action.type}: Clip "${CLIP_ID}" is not a writable MIDI clip`,
                actions: [],
            });
            expect(currentNotes()).toEqual(before);
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toEqual([]);
        }
    );

    it('keeps a projected no-op atomic transform on a locked clip on the validation path', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);
        setInvalidMidiTarget('locked');

        const result = await executeAppActionBatch(
            [{ type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 0 } }],
            { requireCompensation: true }
        );

        expect(result).toEqual({
            status: 'conflicted',
            reason: `Action conflicts with current project state: transposeNotes: Clip "${CLIP_ID}" is not a writable MIDI clip`,
            actions: [],
        });
        expect(currentNotes()).toEqual(before);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual([]);
    });

    it.each(
        atomicTransformCases.flatMap((testCase) =>
            invalidMidiTargets.map((invalidTarget) => ({
                ...testCase,
                invalidTarget,
            }))
        )
    )('refuses $name directly against a $invalidTarget target before notes or history change', async (testCase) => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);
        setInvalidMidiTarget(testCase.invalidTarget);

        await expect(executeAppAction(structuredClone(testCase.action))).rejects.toThrow(
            `Action conflicts with current project state: ${testCase.action.type}`
        );

        expect(currentNotes()).toEqual(before);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual([]);
    });

    it.each(['missing', 'wrong-kind', 'frozen', 'locked', 'moved', 'changed-notes'] as const)(
        'keeps the guarded atomic undo pending when the target is %s',
        async (divergence) => {
            const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
            const transformed = [
                atomicNote('a', 60, 0.125, { velocity: 96 }),
                atomicNote('b', 67, 1.25, { velocity: 96 }),
            ];
            seedNotes(before);
            await expect(
                executeAppActionBatch([{ type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } }], {
                    requireCompensation: true,
                })
            ).resolves.toMatchObject({ status: 'committed' });

            const track = trackStore.value!.tracks[0]!;
            const clip = track.clips[0]!;
            if (divergence === 'missing') {
                setTrackStoreState({ ...defaultTrackState, tracks: [] });
            } else if (divergence === 'wrong-kind') {
                setTrackStoreState({
                    ...defaultTrackState,
                    tracks: [{ ...track, clips: [{ ...clip, type: 'audio' }] }],
                });
            } else if (divergence === 'frozen') {
                setTrackStoreState({ ...defaultTrackState, tracks: [{ ...track, frozen: true }] });
            } else if (divergence === 'locked') {
                setTrackStoreState({
                    ...defaultTrackState,
                    tracks: [{ ...track, clips: [{ ...clip, locked: true }] }],
                });
            } else if (divergence === 'moved') {
                const movedTrack = createTrack({ id: 'track-2', kind: 'midi', name: 'Moved MIDI' });
                setTrackStoreState({
                    ...defaultTrackState,
                    tracks: [
                        { ...track, clips: [] },
                        { ...movedTrack, clips: [{ ...clip, trackId: movedTrack.id }] },
                    ],
                });
            } else {
                const laterNote = atomicNote('b', 72, 2.5, { id: 'later' });
                midiStore.set({
                    ...midiStore.value!,
                    notesByClipId: { ...midiStore.value!.notesByClipId, [CLIP_ID]: [...transformed, laterNote] },
                });
            }

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            let expectedCurrentNotes = transformed;
            if (divergence === 'changed-notes') {
                expectedCurrentNotes = [...transformed, atomicNote('b', 72, 2.5, { id: 'later' })];
            }
            expect(currentNotes()).toEqual(expectedCurrentNotes);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toEqual([]);
        }
    );

    it.each(['same-track', 'different-track'] as const)(
        'keeps guarded atomic undo pending when the live clip id is duplicated on the %s',
        async (location) => {
            const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
            const transformed = [
                atomicNote('a', 60, 0.125, { velocity: 96 }),
                atomicNote('b', 67, 1.25, { velocity: 96 }),
            ];
            seedNotes(before);
            await expect(
                executeAppActionBatch([{ type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } }], {
                    requireCompensation: true,
                })
            ).resolves.toMatchObject({ status: 'committed' });

            duplicateMidiClip(location);

            await expect(undo()).resolves.toEqual({ headConsumed: false });
            expect(currentNotes()).toEqual(transformed);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(undoStore.value?.future).toEqual([]);
        }
    );

    it.each(['same-track', 'different-track'] as const)(
        'keeps guarded atomic redo pending when the live clip id is duplicated on the %s',
        async (location) => {
            const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
            seedNotes(before);
            await expect(
                executeAppActionBatch([{ type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } }], {
                    requireCompensation: true,
                })
            ).resolves.toMatchObject({ status: 'committed' });
            await expect(undo()).resolves.toEqual({ headConsumed: true });

            duplicateMidiClip(location);

            await redo();
            expect(currentNotes()).toEqual(before);
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toHaveLength(1);
        }
    );

    it('keeps a stale redo entry and preserves edits made after undo', async () => {
        const before = seedNotes([note('a', 60, 0.11)]);
        await executeAppAction({
            type: 'transposeNotes',
            payload: { clipId: CLIP_ID, semitones: 7 },
        });
        await undo();

        const laterNote = note('later', 72, 1.25);
        const state = midiStore.value;
        if (!state) {
            throw new Error('Expected MIDI state');
        }
        midiStore.set({
            ...state,
            notesByClipId: { ...state.notesByClipId, [CLIP_ID]: [...before, laterNote] },
        });

        await expect(redo()).resolves.toBeUndefined();

        expect(currentNotes()).toEqual([...before, laterNote]);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications).toEqual([
            { message: 'Cannot redo "Transpose +7 semitones": project state has changed', level: 'warning' },
        ]);
    });

    it('keeps a stale transform undo entry and preserves later divergent notes', async () => {
        seedNotes([note('a', 60, 0.11)]);
        await executeAppAction({
            type: 'transposeNotes',
            payload: { clipId: CLIP_ID, semitones: 7 },
        });
        const laterNote = note('later', 72, 1.25);
        const state = midiStore.value;
        if (!state) {
            throw new Error('Expected MIDI state');
        }
        midiStore.set({
            ...state,
            notesByClipId: { ...state.notesByClipId, [CLIP_ID]: [...currentNotes(), laterNote] },
        });

        // The stale entry stays at the head of `past`, so the call consumed nothing.
        await expect(undo()).resolves.toEqual({ headConsumed: false });

        expect(currentNotes()).toContainEqual(laterNote);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(notifications).toEqual([
            { message: 'Cannot undo "Transpose +7 semitones": project state has changed', level: 'warning' },
        ]);
        expect(undoStore.value?.future).toHaveLength(0);
    });
});

describe('grouped non-atomic MIDI note-edit batches (#7475)', () => {
    const SOURCE_CLIP_ID = 'clip-source';

    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetMidiClipTopology();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        transportStore.set({ ...defaultTransportState, tempo: 120 });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        configureAutomergeStoragePort(null);
    });

    type ActionHistoryEntry = Extract<NonNullable<typeof undoHistoryStore.value>['past'][number], { kind: 'action' }>;

    function expectBatchRoundTrip(
        before: MidiNote[],
        expectedAfter: MidiNote[],
        expectedGroupLabel: string
    ): {
        undoEntries: ActionHistoryEntry[];
    } {
        expect(currentNotes()).toEqual(expectedAfter);
        expect(expectedAfter).not.toEqual(before);
        const undoEntries = undoHistoryStore.value?.past ?? [];
        expect(undoEntries).toHaveLength(2);
        const groupId = undoEntries[0]?.groupId;
        expect(groupId).toBeDefined();
        const actionEntries: ActionHistoryEntry[] = [];
        for (const entry of undoEntries) {
            expect(entry.groupId).toBe(groupId);
            expect(entry.groupLabel).toBe(expectedGroupLabel);
            if (entry.kind !== 'action') {
                throw new Error(`Expected action undo entry, got ${entry.kind}`);
            }
            expect(entry.inverseAction).toBeDefined();
            expect(entry.redoAction).toBeDefined();
            actionEntries.push(entry);
        }
        return { undoEntries: actionEntries };
    }

    it('undoes and redoes [transposeNotes, scaleVelocities] and the reverse order in one step', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        const forwardResult = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 12 } },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'transpose-scale', groupLabel: 'Transpose and scale' }
        );
        expect(forwardResult, JSON.stringify(forwardResult)).toMatchObject({ status: 'committed' });
        const expectedForward = mapMidiVelocitiesByCurve({
            notes: transposeMidiNotes({ notes: before, semitones: 12 }),
            curve: 'compress',
            minVelocity: 1,
            maxVelocity: 127,
        });
        const { undoEntries: forwardEntries } = expectBatchRoundTrip(before, expectedForward, 'Transpose and scale');
        expect(forwardEntries[1]?.inverseAction).toMatchObject({
            type: 'restoreMidiClipNotes',
            payload: { clipId: CLIP_ID, expectedNotes: expectedForward },
        });
        expect(forwardEntries[1]?.redoAction).toMatchObject({
            type: 'restoreMidiClipNotes',
            payload: { clipId: CLIP_ID, notes: expectedForward },
        });

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedForward);

        // Reverse order
        clearUndoHistory();
        seedNotes(before);
        const reverseResult = await executeAppActionBatch(
            [
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 5 } },
            ],
            { groupId: 'scale-transpose', groupLabel: 'Scale and transpose' }
        );
        expect(reverseResult).toMatchObject({ status: 'committed' });
        const expectedReverse = transposeMidiNotes({
            notes: mapMidiVelocitiesByCurve({
                notes: before,
                curve: 'compress',
                minVelocity: 1,
                maxVelocity: 127,
            }),
            semitones: 5,
        });
        expectBatchRoundTrip(before, expectedReverse, 'Scale and transpose');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedReverse);
    });

    it('undoes and redoes [transposeNotes, humanizeNotes] and [humanizeNotes, transposeNotes] in one step', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        const forwardResult = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 7 } },
                { type: 'humanizeNotes', payload: { clipId: CLIP_ID, amount: 0.4, seed: 19 } },
            ],
            { groupId: 'transpose-humanize', groupLabel: 'Transpose and humanize' }
        );
        expect(forwardResult, JSON.stringify(forwardResult)).toMatchObject({ status: 'committed' });
        const expectedForward = humanizeMidiNotes({
            notes: transposeMidiNotes({ notes: before, semitones: 7 }),
            timingAmount: 0.4,
            velocityAmount: 0.4,
            seed: 19,
        });
        expectBatchRoundTrip(before, expectedForward, 'Transpose and humanize');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedForward);

        clearUndoHistory();
        seedNotes(before);
        const reverseResult = await executeAppActionBatch(
            [
                { type: 'humanizeNotes', payload: { clipId: CLIP_ID, amount: 0.4, seed: 23 } },
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: -3 } },
            ],
            { groupId: 'humanize-transpose', groupLabel: 'Humanize and transpose' }
        );
        expect(reverseResult).toMatchObject({ status: 'committed' });
        const expectedReverse = transposeMidiNotes({
            notes: humanizeMidiNotes({ notes: before, timingAmount: 0.4, velocityAmount: 0.4, seed: 23 }),
            semitones: -3,
        });
        expectBatchRoundTrip(before, expectedReverse, 'Humanize and transpose');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedReverse);
    });

    it('undoes and redoes [quantizeNotes, scaleVelocities] and [quantizeNoteLengths, humanizeNotes] in one step', async () => {
        const before = [atomicNote('a', 60, 0.11, { duration: 0.375 }), atomicNote('b', 67, 1.18, { duration: 0.625 })];
        seedNotes(before);

        const qResult = await executeAppActionBatch(
            [
                { type: 'quantizeNotes', payload: { clipId: CLIP_ID, gridSize: 0.25 } },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'quantize-scale', groupLabel: 'Quantize and scale' }
        );
        expect(qResult).toMatchObject({ status: 'committed' });
        const afterQ = structuredClone(currentNotes());
        expectBatchRoundTrip(before, afterQ, 'Quantize and scale');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(afterQ);

        clearUndoHistory();
        seedNotes(before);
        const lResult = await executeAppActionBatch(
            [
                { type: 'quantizeNoteLengths', payload: { clipId: CLIP_ID, gridSize: 0.5 } },
                { type: 'humanizeNotes', payload: { clipId: CLIP_ID, amount: 0.3, seed: 31 } },
            ],
            { groupId: 'lengths-humanize', groupLabel: 'Quantize lengths and humanize' }
        );
        expect(lResult).toMatchObject({ status: 'committed' });
        const afterL = structuredClone(currentNotes());
        expectBatchRoundTrip(before, afterL, 'Quantize lengths and humanize');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(afterL);
    });

    it('undoes and redoes [invertNotes, scaleAllVelocities] and [retrogradeNotes, setAllVelocities] in one step', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        const invertResult = await executeAppActionBatch(
            [
                { type: 'invertNotes', payload: { clipId: CLIP_ID } },
                { type: 'scaleAllVelocities', payload: { clipId: CLIP_ID, factor: 0.5 } },
            ],
            { groupId: 'invert-scaleall', groupLabel: 'Invert and scale all' }
        );
        expect(invertResult).toMatchObject({ status: 'committed' });
        const afterInvert = structuredClone(currentNotes());
        expect(afterInvert.map((n) => n.pitch)).toEqual([67, 60]);
        expect(afterInvert.map((n) => n.velocity)).toEqual(
            scaleMidiVelocities({ notes: before, factor: 0.5 }).map((n) => n.velocity)
        );
        expectBatchRoundTrip(before, afterInvert, 'Invert and scale all');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(afterInvert);

        clearUndoHistory();
        seedNotes(before);
        const retroResult = await executeAppActionBatch(
            [
                { type: 'retrogradeNotes', payload: { clipId: CLIP_ID } },
                { type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } },
            ],
            { groupId: 'retrograde-setall', groupLabel: 'Retrograde and set all' }
        );
        expect(retroResult).toMatchObject({ status: 'committed' });
        const afterRetro = structuredClone(currentNotes());
        expect(afterRetro.map((n) => n.velocity)).toEqual(
            setMidiVelocities({ notes: before, velocity: 96 }).map((n) => n.velocity)
        );
        expectBatchRoundTrip(before, afterRetro, 'Retrograde and set all');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(afterRetro);
    });

    it('undoes and redoes [removeShortMidiOverlaps, scaleVelocities] and [transposeNotes, removeShortMidiOverlaps] in one step', async () => {
        const before = [atomicNote('a', 60, 0, { duration: 1.02 }), atomicNote('b', 60, 1, { duration: 0.5 })];
        seedNotes(before);
        const overlapProjected = projectShortMidiOverlapRemoval({
            notes: before,
            tempo: 120,
            maximumOverlapMs: 30,
        })!;

        const firstResult = await executeAppActionBatch(
            [
                {
                    type: 'removeShortMidiOverlaps',
                    payload: {
                        clipId: CLIP_ID,
                        expectedTrackId: TRACK_ID,
                        trackName: 'MIDI',
                        clipName: 'MIDI clip',
                        expectedTempo: 120,
                        maximumOverlapMs: 30,
                        expectedTrackFrozen: false,
                        expectedClipLocked: false,
                        expectedNotes: structuredClone(before),
                    },
                },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'overlap-scale', groupLabel: 'Remove overlaps and scale' }
        );
        expect(firstResult).toMatchObject({ status: 'committed' });
        const expectedFirst = mapMidiVelocitiesByCurve({
            notes: overlapProjected.notes,
            curve: 'compress',
            minVelocity: 1,
            maxVelocity: 127,
        });
        expectBatchRoundTrip(before, expectedFirst, 'Remove overlaps and scale');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedFirst);

        // transposeNotes followed by removeShortMidiOverlaps matching the transposed notes
        clearUndoHistory();
        seedNotes(before);
        const transposedBefore = transposeMidiNotes({ notes: before, semitones: 4 });
        const transposedProjected = projectShortMidiOverlapRemoval({
            notes: transposedBefore,
            tempo: 120,
            maximumOverlapMs: 30,
        })!;
        const secondResult = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 4 } },
                {
                    type: 'removeShortMidiOverlaps',
                    payload: {
                        clipId: CLIP_ID,
                        expectedTrackId: TRACK_ID,
                        trackName: 'MIDI',
                        clipName: 'MIDI clip',
                        expectedTempo: 120,
                        maximumOverlapMs: 30,
                        expectedTrackFrozen: false,
                        expectedClipLocked: false,
                        expectedNotes: structuredClone(transposedBefore),
                    },
                },
            ],
            { groupId: 'transpose-overlap', groupLabel: 'Transpose and remove overlaps' }
        );
        expect(secondResult).toMatchObject({ status: 'committed' });
        expectBatchRoundTrip(before, transposedProjected.notes, 'Transpose and remove overlaps');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(transposedProjected.notes);
    });

    it('undoes and redoes [copyMidiArticulations, scaleVelocities] and [transposeNotes(target), copyMidiArticulations] in one step', async () => {
        if (
            addClip({
                id: SOURCE_CLIP_ID,
                trackId: TRACK_ID,
                startBeat: 4,
                endBeat: 8,
                name: 'Source clip',
                type: 'midi',
            }) === null
        ) {
            throw new Error('Expected source MIDI clip fixture');
        }
        const sourceNotes: MidiNote[] = [
            atomicNote('a', 60, 0, { id: 's1', articulation: 'staccato' }),
            atomicNote('b', 64, 1, { id: 's2', articulation: 'legato' }),
        ];
        const targetBefore: MidiNote[] = [atomicNote('a', 60, 0), atomicNote('b', 67, 1)];
        const notePairs = [
            { sourceNoteId: 's1', targetNoteId: 'a' },
            { sourceNoteId: 's2', targetNoteId: 'b' },
        ];
        midiStore.set({
            notesByClipId: {
                [SOURCE_CLIP_ID]: structuredClone(sourceNotes),
                [CLIP_ID]: structuredClone(targetBefore),
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        const firstResult = await executeAppActionBatch(
            [
                {
                    type: 'copyMidiArticulations',
                    payload: {
                        trackId: TRACK_ID,
                        sourceClipId: SOURCE_CLIP_ID,
                        targetClipId: CLIP_ID,
                        notePairs,
                        expectedSourceNotes: structuredClone(sourceNotes),
                        expectedTargetNotes: structuredClone(targetBefore),
                        expectedTrackFrozen: false,
                        expectedSourceClipLocked: false,
                        expectedTargetClipLocked: false,
                    },
                },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'copy-scale', groupLabel: 'Copy articulations and scale' }
        );
        expect(firstResult).toMatchObject({ status: 'committed' });
        const copied = copyMidiArticulationsToNotes({
            sourceNotes,
            targetNotes: targetBefore,
            notePairs,
        })!;
        const expectedFirst = mapMidiVelocitiesByCurve({
            notes: copied,
            curve: 'compress',
            minVelocity: 1,
            maxVelocity: 127,
        });
        expectBatchRoundTrip(targetBefore, expectedFirst, 'Copy articulations and scale');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(targetBefore);
        await redo();
        expect(currentNotes()).toEqual(expectedFirst);

        // transposeNotes(target) followed by copyMidiArticulations matching the transposed target notes
        clearUndoHistory();
        midiStore.set({
            notesByClipId: {
                [SOURCE_CLIP_ID]: structuredClone(sourceNotes),
                [CLIP_ID]: structuredClone(targetBefore),
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const transposedTarget = transposeMidiNotes({ notes: targetBefore, semitones: 5 });
        const expectedSecond = copyMidiArticulationsToNotes({
            sourceNotes,
            targetNotes: transposedTarget,
            notePairs,
        })!;
        const secondResult = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 5 } },
                {
                    type: 'copyMidiArticulations',
                    payload: {
                        trackId: TRACK_ID,
                        sourceClipId: SOURCE_CLIP_ID,
                        targetClipId: CLIP_ID,
                        notePairs,
                        expectedSourceNotes: structuredClone(sourceNotes),
                        expectedTargetNotes: structuredClone(transposedTarget),
                        expectedTrackFrozen: false,
                        expectedSourceClipLocked: false,
                        expectedTargetClipLocked: false,
                    },
                },
            ],
            { groupId: 'transpose-copy', groupLabel: 'Transpose and copy articulations' }
        );
        expect(secondResult).toMatchObject({ status: 'committed' });
        expectBatchRoundTrip(targetBefore, expectedSecond, 'Transpose and copy articulations');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(targetBefore);
        await redo();
        expect(currentNotes()).toEqual(expectedSecond);
    });

    it('preserves collaborator conflict detection on both undo and redo after a grouped batch', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        const result = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 12 } },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'conflict-batch', groupLabel: 'Transpose and scale' }
        );
        expect(result).toMatchObject({ status: 'committed' });
        const afterBatch = structuredClone(currentNotes());

        // Collaborator edits after commit -> undo refuses and preserves collaborator's note
        const collabUndoNote = note('collab-undo', 75, 2.0);
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { ...midiStore.value!.notesByClipId, [CLIP_ID]: [...afterBatch, collabUndoNote] },
        });
        await expect(undo()).resolves.toEqual({ headConsumed: false });
        expect(currentNotes()).toContainEqual(collabUndoNote);
        expect(undoStore.value?.past).toHaveLength(2);

        // Restore exact post-batch state so undo succeeds cleanly
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { ...midiStore.value!.notesByClipId, [CLIP_ID]: structuredClone(afterBatch) },
        });
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);

        // Collaborator edits after undo -> redo refuses and preserves collaborator's note
        const collabRedoNote = note('collab-redo', 79, 2.5);
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { ...midiStore.value!.notesByClipId, [CLIP_ID]: [...before, collabRedoNote] },
        });
        await redo();
        expect(currentNotes()).toContainEqual(collabRedoNote);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(2);
    });

    it('undoes and redoes [transposeNotes, addNotes] and unseeded [humanizeNotes, addNotes] in one step', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        const addedNote = { id: 'added-1', pitch: 72, startBeat: 2, duration: 0.5, velocity: 100, probability: 100 };
        seedNotes(before);

        const transposeAddResult = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 12 } },
                { type: 'addNotes', payload: { clipId: CLIP_ID, notes: [structuredClone(addedNote)] } },
            ],
            { groupId: 'transpose-add', groupLabel: 'Transpose and add notes' }
        );
        expect(transposeAddResult, JSON.stringify(transposeAddResult)).toMatchObject({ status: 'committed' });
        const expectedTransposeAdd = [...transposeMidiNotes({ notes: before, semitones: 12 }), addedNote];
        expectBatchRoundTrip(before, expectedTransposeAdd, 'Transpose and add notes');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(expectedTransposeAdd);

        clearUndoHistory();
        seedNotes(before);
        const humanizeAction: AppAction = {
            type: 'humanizeNotes',
            payload: { clipId: CLIP_ID, amount: 0.4 },
        };
        const humanizeAddResult = await executeAppActionBatch(
            [humanizeAction, { type: 'addNotes', payload: { clipId: CLIP_ID, notes: [structuredClone(addedNote)] } }],
            { groupId: 'humanize-add', groupLabel: 'Humanize and add notes' }
        );
        expect(humanizeAddResult, JSON.stringify(humanizeAddResult)).toMatchObject({ status: 'committed' });
        const afterHumanizeAdd = structuredClone(currentNotes());
        expect(afterHumanizeAdd).toHaveLength(3);
        expect(afterHumanizeAdd.map((candidate) => candidate.id)).toEqual(['a', 'b', 'added-1']);
        expect(afterHumanizeAdd.slice(0, 2)).not.toEqual(before);
        expectBatchRoundTrip(before, afterHumanizeAdd, 'Humanize and add notes');

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentNotes()).toEqual(before);
        await redo();
        expect(currentNotes()).toEqual(afterHumanizeAdd);
    });

    it('undoes and redoes batches that edit the articulation source clip alongside copyMidiArticulations', async () => {
        if (
            addClip({
                id: SOURCE_CLIP_ID,
                trackId: TRACK_ID,
                startBeat: 4,
                endBeat: 8,
                name: 'Source clip',
                type: 'midi',
            }) === null
        ) {
            throw new Error('Expected source MIDI clip fixture');
        }
        const sourceBefore: MidiNote[] = [
            atomicNote('a', 60, 0, { id: 's1', articulation: 'staccato' }),
            atomicNote('b', 64, 1, { id: 's2', articulation: 'legato' }),
        ];
        const targetBefore: MidiNote[] = [atomicNote('a', 60, 0), atomicNote('b', 67, 1)];
        const notePairs = [
            { sourceNoteId: 's1', targetNoteId: 'a' },
            { sourceNoteId: 's2', targetNoteId: 'b' },
        ];
        const seedPair = () => {
            midiStore.set({
                notesByClipId: {
                    [SOURCE_CLIP_ID]: structuredClone(sourceBefore),
                    [CLIP_ID]: structuredClone(targetBefore),
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
        };
        const currentSourceNotes = () => midiStore.value?.notesByClipId[SOURCE_CLIP_ID] ?? [];

        // copyMidiArticulations followed by transposeNotes(source): undo restores source before target guard runs
        seedPair();
        const copiedTarget = copyMidiArticulationsToNotes({
            sourceNotes: sourceBefore,
            targetNotes: targetBefore,
            notePairs,
        })!;
        const transposedSource = transposeMidiNotes({ notes: sourceBefore, semitones: 3 });

        const copyThenTranspose = await executeAppActionBatch(
            [
                {
                    type: 'copyMidiArticulations',
                    payload: {
                        trackId: TRACK_ID,
                        sourceClipId: SOURCE_CLIP_ID,
                        targetClipId: CLIP_ID,
                        notePairs,
                        expectedSourceNotes: structuredClone(sourceBefore),
                        expectedTargetNotes: structuredClone(targetBefore),
                        expectedTrackFrozen: false,
                        expectedSourceClipLocked: false,
                        expectedTargetClipLocked: false,
                    },
                },
                { type: 'transposeNotes', payload: { clipId: SOURCE_CLIP_ID, semitones: 3 } },
            ],
            { groupId: 'copy-then-transpose-source', groupLabel: 'Copy articulations and transpose source' }
        );
        expect(copyThenTranspose, JSON.stringify(copyThenTranspose)).toMatchObject({ status: 'committed' });
        expectBatchRoundTrip(targetBefore, copiedTarget, 'Copy articulations and transpose source');
        expect(currentSourceNotes()).toEqual(transposedSource);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentSourceNotes()).toEqual(sourceBefore);
        expect(currentNotes()).toEqual(targetBefore);

        await redo();
        expect(currentSourceNotes()).toEqual(transposedSource);
        expect(currentNotes()).toEqual(copiedTarget);

        // transposeNotes(source) followed by copyMidiArticulations expecting transposed source
        clearUndoHistory();
        seedPair();
        const transposeThenCopy = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: SOURCE_CLIP_ID, semitones: 3 } },
                {
                    type: 'copyMidiArticulations',
                    payload: {
                        trackId: TRACK_ID,
                        sourceClipId: SOURCE_CLIP_ID,
                        targetClipId: CLIP_ID,
                        notePairs,
                        expectedSourceNotes: structuredClone(transposedSource),
                        expectedTargetNotes: structuredClone(targetBefore),
                        expectedTrackFrozen: false,
                        expectedSourceClipLocked: false,
                        expectedTargetClipLocked: false,
                    },
                },
            ],
            { groupId: 'transpose-source-then-copy', groupLabel: 'Transpose source and copy articulations' }
        );
        expect(transposeThenCopy, JSON.stringify(transposeThenCopy)).toMatchObject({ status: 'committed' });
        expectBatchRoundTrip(targetBefore, copiedTarget, 'Transpose source and copy articulations');
        expect(currentSourceNotes()).toEqual(transposedSource);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(currentSourceNotes()).toEqual(sourceBefore);
        expect(currentNotes()).toEqual(targetBefore);

        await redo();
        expect(currentSourceNotes()).toEqual(transposedSource);
        expect(currentNotes()).toEqual(copiedTarget);
    });

    it.each([
        {
            name: 'transposeNotes with NaN semitones',
            check: () => {
                const action = { type: 'transposeNotes' as const, payload: { clipId: CLIP_ID, semitones: Number.NaN } };
                return {
                    valid: handleTransposeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleTransposeNotes.execute(action),
                };
            },
        },
        {
            name: 'quantizeNotes with gridSize 0',
            check: () => {
                const action = { type: 'quantizeNotes' as const, payload: { clipId: CLIP_ID, gridSize: 0 } };
                return {
                    valid: handleQuantizeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleQuantizeNotes.execute(action),
                };
            },
        },
        {
            name: 'quantizeNotes with negative gridSize',
            check: () => {
                const action = { type: 'quantizeNotes' as const, payload: { clipId: CLIP_ID, gridSize: -0.25 } };
                return {
                    valid: handleQuantizeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleQuantizeNotes.execute(action),
                };
            },
        },
        {
            name: 'quantizeNotes with NaN gridSize',
            check: () => {
                const action = { type: 'quantizeNotes' as const, payload: { clipId: CLIP_ID, gridSize: Number.NaN } };
                return {
                    valid: handleQuantizeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleQuantizeNotes.execute(action),
                };
            },
        },
        {
            name: 'quantizeNotes with NaN strength',
            check: () => {
                const action = {
                    type: 'quantizeNotes' as const,
                    payload: { clipId: CLIP_ID, gridSize: 0.25, strength: Number.NaN },
                };
                return {
                    valid: handleQuantizeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleQuantizeNotes.execute(action),
                };
            },
        },
        {
            name: 'quantizeNotes with NaN swing',
            check: () => {
                const action = {
                    type: 'quantizeNotes' as const,
                    payload: { clipId: CLIP_ID, gridSize: 0.25, swing: Number.NaN },
                };
                return {
                    valid: handleQuantizeNotes.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleQuantizeNotes.execute(action),
                };
            },
        },
        {
            name: 'scaleAllVelocities with NaN factor',
            check: () => {
                const action = {
                    type: 'scaleAllVelocities' as const,
                    payload: { clipId: CLIP_ID, factor: Number.NaN },
                };
                return {
                    valid: handleScaleAllVelocities.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleScaleAllVelocities.execute(action),
                };
            },
        },
        {
            name: 'setAllVelocities with NaN velocity',
            check: () => {
                const action = {
                    type: 'setAllVelocities' as const,
                    payload: { clipId: CLIP_ID, velocity: Number.NaN },
                };
                return {
                    valid: handleSetAllVelocities.validate?.(action, { actions: [action], actionIndex: 0 }),
                    result: handleSetAllVelocities.execute(action),
                };
            },
        },
    ])('refuses $name in both validate and execute without mutating midiStore', ({ check }) => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);

        expect(check()).toEqual({ valid: false, result: { status: 'conflict' } });
        expect(currentNotes()).toEqual(before);
    });
});

describe('grouped MIDI note-edit batch CRDT authority (#7475)', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('batch note edit projection test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetMidiClipTopology();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('projects selected humanization between add and transpose for grouped CRDT undo and redo', async () => {
        const before = [atomicNote('a', 60, 0.5), atomicNote('b', 67, 1.25)];
        const added = { id: 'added', pitch: 72, startBeat: 2, duration: 0.5, velocity: 80, probability: 100 };
        seedNotes(before);
        flushAutomergeStorageWrites();

        const humanized = humanizeMidiNotes({
            notes: [...before, added],
            timingAmount: 1,
            velocityAmount: 1,
            seed: 17,
            noteIds: ['a', 'added'],
        });
        const expectedAfter = transposeMidiNotes({ notes: humanized, semitones: 2, noteIds: ['added'] });
        const readDocNotes = () => {
            const doc = getCrdtDoc('root') as { midi?: { notesByClipId?: Record<string, MidiNote[]> } } | null;
            return doc?.midi?.notesByClipId?.[CLIP_ID];
        };
        const result = await executeAppActionBatch(
            [
                { type: 'addNotes', payload: { clipId: CLIP_ID, notes: [added] } },
                {
                    type: 'humanizeNotes',
                    payload: { clipId: CLIP_ID, amount: 1, velocityAmount: 1, seed: 17, noteIds: ['a', 'added'] },
                },
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 2, noteIds: ['added'] } },
            ],
            { groupId: 'selected-humanize-prefix', groupLabel: 'Add, humanize and transpose' }
        );
        flushAutomergeStorageWrites();

        expect(result).toMatchObject({ status: 'committed' });
        expect(currentNotes()).toEqual(expectedAfter);
        expect(readDocNotes()).toEqual(expectedAfter);
        expect(expectedAfter[0]?.velocity).toBe(68);
        expect(expectedAfter[2]?.velocity).toBe(92);
        expect(expectedAfter[2]?.pitch).toBe(74);
        expect(expectedAfter[2]?.startBeat).not.toBe(added.startBeat);
        expect(expectedAfter[1]).toEqual(before[1]);
        const entries = undoHistoryStore.value?.past ?? [];
        expect(entries).toHaveLength(3);
        expect(entries[2]).toMatchObject({
            kind: 'action',
            inverseAction: {
                type: 'restoreMidiClipNotes',
                payload: { clipId: CLIP_ID, notes: humanized, expectedNotes: expectedAfter },
            },
        });

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(currentNotes()).toEqual(before);
        expect(readDocNotes()).toEqual(before);

        await redo();
        flushAutomergeStorageWrites();
        expect(currentNotes()).toEqual(expectedAfter);
        expect(readDocNotes()).toEqual(expectedAfter);
    });

    it('keeps raw CRDT doc and midiStore aligned across commit, single undo, and single redo', async () => {
        const before = [atomicNote('a', 60, 0.125), atomicNote('b', 67, 1.25)];
        seedNotes(before);
        flushAutomergeStorageWrites();

        const expectedAfter = mapMidiVelocitiesByCurve({
            notes: transposeMidiNotes({ notes: before, semitones: 12 }),
            curve: 'compress',
            minVelocity: 1,
            maxVelocity: 127,
        });

        const readDocNotes = () => {
            const doc = getCrdtDoc('root') as { midi?: { notesByClipId?: Record<string, MidiNote[]> } } | null;
            return doc?.midi?.notesByClipId?.[CLIP_ID];
        };

        const result = await executeAppActionBatch(
            [
                { type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 12 } },
                { type: 'scaleVelocities', payload: { clipId: CLIP_ID, curve: 'compress' } },
            ],
            { groupId: 'crdt-transpose-scale', groupLabel: 'Transpose and scale' }
        );
        flushAutomergeStorageWrites();

        expect(result).toMatchObject({ status: 'committed' });
        expect(currentNotes()).toEqual(expectedAfter);
        expect(readDocNotes()).toEqual(expectedAfter);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(currentNotes()).toEqual(before);
        expect(readDocNotes()).toEqual(before);

        await redo();
        flushAutomergeStorageWrites();
        expect(currentNotes()).toEqual(expectedAfter);
        expect(readDocNotes()).toEqual(expectedAfter);
    });
});

describe('atomic batch projected no-ops (#7477)', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('atomic batch projected noop test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getMidiNoteTransformHandlers());
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetMidiClipTopology();
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    function readDocNotes() {
        const doc = getCrdtDoc('root') as { midi?: { notesByClipId?: Record<string, MidiNote[]> } } | null;
        return doc?.midi?.notesByClipId?.[CLIP_ID];
    }

    it('commits a repeated scaleVelocities atomic batch, records only the first action, and replays undo/redo', async () => {
        const before = [atomicNote('a', 60, 0.125, { velocity: 40 }), atomicNote('b', 67, 1.25, { velocity: 80 })];
        seedNotes(before);
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [
                {
                    type: 'scaleVelocities',
                    payload: { clipId: CLIP_ID, curve: 'linear', minVelocity: 1, maxVelocity: 127 },
                },
                {
                    type: 'scaleVelocities',
                    payload: { clipId: CLIP_ID, curve: 'linear', minVelocity: 1, maxVelocity: 127 },
                },
            ],
            {
                groupId: 'atomic-repeated-scale',
                groupLabel: 'Scale velocities twice',
                requireCompensation: true,
            }
        );
        flushAutomergeStorageWrites();

        expect(result).toMatchObject({ status: 'committed' });
        expect(result.actions).toHaveLength(1);
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([1, 127]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([1, 127]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toEqual([]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([40, 80]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([40, 80]);
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([1, 127]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([1, 127]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('commits setAllVelocities(127) followed by humanizeNotes when humanize is only a projected no-op', async () => {
        const before = [atomicNote('a', 60, 0.125, { velocity: 40 }), atomicNote('b', 67, 1.25, { velocity: 80 })];
        seedNotes(before);
        flushAutomergeStorageWrites();

        const humanizeAction = {
            type: 'humanizeNotes' as const,
            payload: { clipId: CLIP_ID, amount: 0, velocityAmount: 0.2, seed: 9 },
        };
        // Live pre-batch notes are [40, 80], so seed 9 increases both velocities before clamping.
        expect(handleHumanizeNotes.isNoop?.(humanizeAction)).toBe(false);

        const result = await executeAppActionBatch(
            [{ type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 127 } }, humanizeAction],
            {
                groupId: 'atomic-max-velocity-humanize',
                groupLabel: 'Max velocity and humanize',
                requireCompensation: true,
            }
        );
        flushAutomergeStorageWrites();

        expect(result).toMatchObject({ status: 'committed' });
        expect(result.actions).toHaveLength(1);
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([127, 127]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([127, 127]);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toEqual([]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([40, 80]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([40, 80]);

        await redo();
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([127, 127]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([127, 127]);
    });

    it('commits a repeated setAllVelocities atomic batch, skips the second action, and replays undo/redo', async () => {
        const before = [atomicNote('a', 60, 0.125, { velocity: 40 }), atomicNote('b', 67, 1.25, { velocity: 80 })];
        seedNotes(before);
        flushAutomergeStorageWrites();

        const result = await executeAppActionBatch(
            [
                { type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } },
                { type: 'setAllVelocities', payload: { clipId: CLIP_ID, velocity: 96 } },
            ],
            {
                groupId: 'atomic-repeated-set-velocity',
                groupLabel: 'Set velocities twice',
                requireCompensation: true,
            }
        );
        flushAutomergeStorageWrites();

        expect(result).toMatchObject({ status: 'committed' });
        expect(result.actions).toHaveLength(1);
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([96, 96]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([96, 96]);
        expect(undoStore.value?.past).toHaveLength(1);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([40, 80]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([40, 80]);

        await redo();
        flushAutomergeStorageWrites();
        expect(currentNotes().map((candidate) => candidate.velocity)).toEqual([96, 96]);
        expect(readDocNotes()?.map((candidate) => candidate.velocity)).toEqual([96, 96]);
    });
});
