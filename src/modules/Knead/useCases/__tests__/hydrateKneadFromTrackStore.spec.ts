import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    sanitizeTrackSnapshot,
    trackStore,
    type Clip,
    type ClipKneadState,
    type Track,
} from '#/modules/Arrangement/stores';

import { defaultKneadState, kneadStore, type KneadClipState, type NoteBlob } from '../../stores/kneadStore';
import { analyzeClipPitch } from '../analyzeClipPitch';
import { expandClipKneadState } from '../expandClipKneadState';
import { hydrateKneadFromTrackStore } from '../hydrateKneadFromTrackStore';
import { kneadClipOperations } from '../kneadClipOperations';
import { projectClipKneadState } from '../projectClipKneadState';

const { analyzePitchForClip } = vi.hoisted(() => ({ analyzePitchForClip: vi.fn() }));

// The engine boundary only: analysis, note segmentation and both stores stay real.
vi.mock('#/modules/AudioEngine/useCases', () => ({ analyzePitchForClip }));

const fakeDoc: Record<string, unknown> = {};

function configureFakeCrdtPort(): void {
    configureAutomergeStoragePort({
        getDoc: () => fakeDoc,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            changeFn(fakeDoc);
        },
    });
}

function makeBlob(overrides: Partial<NoteBlob> = {}): NoteBlob {
    return {
        id: 'blob-1',
        startTime: 0.25,
        endTime: 0.75,
        pitchCenterCents: 6050,
        originalPitchCenterCents: 6000,
        pitchCurveCents: [-10, 0, 12],
        voicedConfidence: 0.92,
        driftPercent: 0,
        vibratoDepthPercent: 0,
        vibratoRateHz: 0,
        formantShiftCents: 0,
        gainDb: 0,
        muted: false,
        ...overrides,
    };
}

function makeClipState(clipId: string, overrides: Partial<KneadClipState> = {}): KneadClipState {
    return {
        clipId,
        blobs: [],
        retuneSpeedMs: 25,
        toleranceCents: 25,
        toleranceTimeMs: 30,
        humanizePercent: 40,
        formantPreserve: true,
        ...overrides,
    };
}

function makeTrack(clips: Array<{ id: string; kneadState?: ClipKneadState }>): Track {
    return {
        id: 'track-1',
        name: 'Vocals',
        kind: 'audio',
        color: '#ffffff',
        gain: 1,
        pan: 0,
        muted: false,
        soloed: false,
        armed: false,
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        clips: clips.map((clip): Clip => {
            const entry: Clip = {
                id: clip.id,
                trackId: 'track-1',
                name: clip.id,
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#ffffff',
                locked: false,
                muted: false,
            };
            if (clip.kneadState !== undefined) {
                entry.kneadState = clip.kneadState;
            }
            return entry;
        }),
    };
}

function setTrackClips(clips: Array<{ id: string; kneadState?: ClipKneadState }>): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: [makeTrack(clips)],
    });
}

function reloadKneadFromCrdtDoc(): void {
    flushAutomergeStorageWrites();
    // Detach in-memory references before running kneadStore's real CRDT sanitizer.
    fakeDoc.knead = structuredClone(fakeDoc.knead);
    kneadStore.hydrate();
}

describe('hydrateKneadFromTrackStore', () => {
    beforeEach(() => {
        for (const key of Object.keys(fakeDoc)) {
            delete fakeDoc[key];
        }
        configureFakeCrdtPort();
        trackStore.set(defaultTrackState);
        kneadStore.set({ ...defaultKneadState, clips: {}, contours: {} });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('expands a projected ClipKneadState into a full KneadClipState that survives CRDT reload', () => {
        const authored = makeClipState('clip-1', {
            retuneSpeedMs: 65,
            toleranceCents: 42,
            toleranceTimeMs: 18,
            humanizePercent: 15,
            formantPreserve: false,
            blobs: [
                makeBlob({
                    id: 'blob-a',
                    startTime: 0.1,
                    endTime: 0.4,
                    pitchCenterCents: 6200,
                    originalPitchCenterCents: 6180,
                    pitchCurveCents: [-4, 2, 7],
                    voicedConfidence: 0.88,
                    driftPercent: 12,
                    vibratoDepthPercent: 30,
                    vibratoRateHz: 5.5,
                    formantShiftCents: -25,
                    gainDb: -2,
                    muted: true,
                }),
                makeBlob({
                    id: 'blob-b',
                    startTime: 0.5,
                    endTime: 0.9,
                    pitchCenterCents: 6400,
                    originalPitchCenterCents: 6400,
                    pitchCurveCents: [0, -3],
                    voicedConfidence: 0.95,
                }),
            ],
        });
        const projected = projectClipKneadState(authored);
        // Run through the real Arrangement snapshot normalizer as on document load.
        const restoredTracks = sanitizeTrackSnapshot(
            structuredClone({
                tracks: [makeTrack([{ id: 'clip-1', kneadState: projected }])],
                selectedTrackId: null,
            })
        );
        trackStore.set(restoredTracks);

        hydrateKneadFromTrackStore();

        const expected: KneadClipState = {
            clipId: 'clip-1',
            retuneSpeedMs: 65,
            toleranceCents: 25,
            toleranceTimeMs: 30,
            humanizePercent: 15,
            formantPreserve: false,
            blobs: [
                {
                    id: 'blob-a',
                    startTime: 0.1,
                    endTime: 0.4,
                    pitchCenterCents: 6200,
                    originalPitchCenterCents: 6180,
                    pitchCurveCents: [-4, 2, 7],
                    voicedConfidence: 0.88,
                    driftPercent: 0,
                    vibratoDepthPercent: 0,
                    vibratoRateHz: 0,
                    formantShiftCents: 0,
                    gainDb: 0,
                    muted: false,
                },
                {
                    id: 'blob-b',
                    startTime: 0.5,
                    endTime: 0.9,
                    pitchCenterCents: 6400,
                    originalPitchCenterCents: 6400,
                    pitchCurveCents: [0, -3],
                    voicedConfidence: 0.95,
                    driftPercent: 0,
                    vibratoDepthPercent: 0,
                    vibratoRateHz: 0,
                    formantShiftCents: 0,
                    gainDb: 0,
                    muted: false,
                },
            ],
        };

        expect(kneadStore.value?.clips['clip-1']).toEqual(expected);

        // The hydrated record written to the CRDT knead slot must pass
        // kneadStore's real sanitize_knead_clip_state / sanitize_note_blob checks.
        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']).toEqual(expected);
    });

    it('fills omitted originalPitchCenterCents from existing blob or falls back to pitchCenterCents', () => {
        const legacyProjected: ClipKneadState = {
            retuneSpeedMs: 30,
            humanizePercent: 20,
            formantPreserve: true,
            blobs: [
                {
                    id: 'blob-new',
                    startTime: 0,
                    endTime: 0.5,
                    pitchCenterCents: 6120,
                    pitchCurveCents: [1, -1],
                    voicedConfidence: 0.9,
                },
            ],
        };
        setTrackClips([{ id: 'clip-1', kneadState: legacyProjected }]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(6120);

        // When an already-hydrated blob has a finite originalPitchCenterCents,
        // a projected update that omits it must preserve the existing original.
        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': makeClipState('clip-1', {
                    blobs: [
                        makeBlob({
                            id: 'blob-existing',
                            pitchCenterCents: 6100,
                            originalPitchCenterCents: 6000,
                        }),
                    ],
                }),
            },
        });
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    retuneSpeedMs: 30,
                    humanizePercent: 20,
                    formantPreserve: true,
                    blobs: [
                        {
                            id: 'blob-existing',
                            startTime: 0.25,
                            endTime: 0.75,
                            pitchCenterCents: 6250,
                            pitchCurveCents: [-10, 0, 12],
                            voicedConfidence: 0.92,
                        },
                    ],
                },
            },
        ]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.pitchCenterCents).toBe(6250);
        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(6000);

        // When the projected blob provides a finite originalPitchCenterCents,
        // it takes precedence over the existing in-memory value.
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    retuneSpeedMs: 30,
                    humanizePercent: 20,
                    formantPreserve: true,
                    blobs: [
                        {
                            id: 'blob-existing',
                            startTime: 0.25,
                            endTime: 0.75,
                            pitchCenterCents: 6250,
                            originalPitchCenterCents: 5900,
                            pitchCurveCents: [-10, 0, 12],
                            voicedConfidence: 0.92,
                        },
                    ],
                },
            },
        ]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(5900);

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(5900);

        // When both projected and existing originalPitchCenterCents are absent
        // or non-finite, hydration must fall back to the blob's pitchCenterCents.
        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': makeClipState('clip-1', {
                    blobs: [
                        makeBlob({
                            id: 'blob-nan-original',
                            pitchCenterCents: 6100,
                            originalPitchCenterCents: Number.NaN,
                        }),
                    ],
                }),
            },
        });
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    retuneSpeedMs: 30,
                    humanizePercent: 20,
                    formantPreserve: true,
                    blobs: [
                        {
                            id: 'blob-nan-original',
                            startTime: 0.25,
                            endTime: 0.75,
                            pitchCenterCents: 6250,
                            pitchCurveCents: [-10, 0, 12],
                            voicedConfidence: 0.92,
                        },
                    ],
                },
            },
        ]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(6250);

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.originalPitchCenterCents).toBe(6250);
    });

    it('preserves Knead-only clip and per-blob tuning across projected updates including reorder, add, and remove', () => {
        const existingBlobA = makeBlob({
            id: 'blob-a',
            pitchCenterCents: 6000,
            originalPitchCenterCents: 6000,
            driftPercent: 18,
            vibratoDepthPercent: 35,
            vibratoRateHz: 5.2,
            formantShiftCents: 40,
            gainDb: -3.5,
            muted: true,
        });
        const existingBlobB = makeBlob({
            id: 'blob-b',
            startTime: 1,
            endTime: 1.5,
            pitchCenterCents: 6200,
            originalPitchCenterCents: 6200,
            pitchCurveCents: [0, 4],
            driftPercent: 7,
            vibratoDepthPercent: 15,
            vibratoRateHz: 4.8,
            formantShiftCents: -15,
            gainDb: 1.5,
            muted: false,
        });
        const removedBlobC = makeBlob({ id: 'blob-c', startTime: 2, endTime: 2.5 });

        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': makeClipState('clip-1', {
                    retuneSpeedMs: 25,
                    toleranceCents: 48,
                    toleranceTimeMs: 14,
                    humanizePercent: 40,
                    formantPreserve: true,
                    blobs: [existingBlobA, existingBlobB, removedBlobC],
                }),
            },
        });

        const updatedProjected = projectClipKneadState(
            makeClipState('clip-1', {
                retuneSpeedMs: 80,
                humanizePercent: 10,
                formantPreserve: false,
                blobs: [
                    // Reordered blob-b with updated curve
                    makeBlob({
                        ...existingBlobB,
                        pitchCurveCents: [5, -5, 2],
                    }),
                    // Updated pitchCenterCents on blob-a
                    makeBlob({
                        ...existingBlobA,
                        pitchCenterCents: 6150,
                    }),
                    // Brand-new blob-d
                    makeBlob({
                        id: 'blob-d',
                        startTime: 3,
                        endTime: 3.4,
                        pitchCenterCents: 6700,
                        originalPitchCenterCents: 6680,
                        pitchCurveCents: [3],
                        voicedConfidence: 0.81,
                    }),
                ],
            })
        );
        setTrackClips([{ id: 'clip-1', kneadState: updatedProjected }]);

        hydrateKneadFromTrackStore();

        const hydrated = kneadStore.value?.clips['clip-1'];
        expect(hydrated).toEqual({
            clipId: 'clip-1',
            retuneSpeedMs: 80,
            toleranceCents: 48,
            toleranceTimeMs: 14,
            humanizePercent: 10,
            formantPreserve: false,
            blobs: [
                {
                    id: 'blob-b',
                    startTime: 1,
                    endTime: 1.5,
                    pitchCenterCents: 6200,
                    originalPitchCenterCents: 6200,
                    pitchCurveCents: [5, -5, 2],
                    voicedConfidence: 0.92,
                    driftPercent: 7,
                    vibratoDepthPercent: 15,
                    vibratoRateHz: 4.8,
                    formantShiftCents: -15,
                    gainDb: 1.5,
                    muted: false,
                },
                {
                    id: 'blob-a',
                    startTime: 0.25,
                    endTime: 0.75,
                    pitchCenterCents: 6150,
                    originalPitchCenterCents: 6000,
                    pitchCurveCents: [-10, 0, 12],
                    voicedConfidence: 0.92,
                    driftPercent: 18,
                    vibratoDepthPercent: 35,
                    vibratoRateHz: 5.2,
                    formantShiftCents: 40,
                    gainDb: -3.5,
                    muted: true,
                },
                {
                    id: 'blob-d',
                    startTime: 3,
                    endTime: 3.4,
                    pitchCenterCents: 6700,
                    originalPitchCenterCents: 6680,
                    pitchCurveCents: [3],
                    voicedConfidence: 0.81,
                    driftPercent: 0,
                    vibratoDepthPercent: 0,
                    vibratoRateHz: 0,
                    formantShiftCents: 0,
                    gainDb: 0,
                    muted: false,
                },
            ],
        });

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']).toEqual(hydrated);
    });

    it('matches duplicate blob IDs in order without cross-contaminating Knead-only fields', () => {
        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': makeClipState('clip-1', {
                    blobs: [
                        makeBlob({ id: 'dup', startTime: 0, endTime: 0.5, gainDb: -4, muted: false }),
                        makeBlob({ id: 'dup', startTime: 1, endTime: 1.5, gainDb: 3, muted: true }),
                    ],
                }),
            },
        });
        const projected = projectClipKneadState(
            makeClipState('clip-1', {
                blobs: [
                    makeBlob({ id: 'dup', startTime: 0, endTime: 0.5, pitchCenterCents: 6010 }),
                    makeBlob({ id: 'dup', startTime: 1, endTime: 1.5, pitchCenterCents: 6020 }),
                    makeBlob({ id: 'dup', startTime: 2, endTime: 2.5, pitchCenterCents: 6030 }),
                ],
            })
        );
        setTrackClips([{ id: 'clip-1', kneadState: projected }]);

        hydrateKneadFromTrackStore();

        const blobs = kneadStore.value?.clips['clip-1']?.blobs ?? [];
        expect(blobs).toHaveLength(3);
        expect(blobs[0]?.gainDb).toBe(-4);
        expect(blobs[0]?.muted).toBe(false);
        expect(blobs[1]?.gainDb).toBe(3);
        expect(blobs[1]?.muted).toBe(true);
        expect(blobs[2]?.gainDb).toBe(0);
        expect(blobs[2]?.muted).toBe(false);
    });

    it('is idempotent when called repeatedly with fresh equal projected references and writes on deep curve changes', () => {
        const initial = makeClipState('clip-1', {
            toleranceCents: 33,
            toleranceTimeMs: 12,
            blobs: [
                makeBlob({
                    id: 'blob-1',
                    pitchCurveCents: [0, 5, -2],
                    driftPercent: 10,
                    gainDb: -1,
                }),
            ],
        });
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': initial } });
        setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(initial) }]);

        const setSpy = vi.spyOn(kneadStore, 'set');
        const subscriber = vi.fn();
        const unsubscribe = kneadStore.subscribe(subscriber);

        try {
            hydrateKneadFromTrackStore();
            // Replace with another fresh projected object reference holding identical values.
            setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(initial) }]);
            hydrateKneadFromTrackStore();

            expect(setSpy).not.toHaveBeenCalled();
            expect(subscriber).not.toHaveBeenCalled();
            expect(kneadStore.value?.clips['clip-1']).toBe(initial);

            // Mutating a single pitchCurveCents sample must be detected and written.
            const changedProjected = projectClipKneadState({
                ...initial,
                blobs: [{ ...initial.blobs[0]!, pitchCurveCents: [0, 6, -2] }],
            });
            setTrackClips([{ id: 'clip-1', kneadState: changedProjected }]);
            hydrateKneadFromTrackStore();

            expect(setSpy).toHaveBeenCalledTimes(1);
            expect(subscriber).toHaveBeenCalledTimes(1);
            expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.pitchCurveCents).toEqual([0, 6, -2]);
            expect(kneadStore.value?.clips['clip-1']?.toleranceCents).toBe(33);
        } finally {
            unsubscribe();
        }
    });

    it('detects single clip-setting updates and mismatched clipId even when blobs are unchanged', () => {
        const base = makeClipState('clip-1', {
            retuneSpeedMs: 25,
            humanizePercent: 40,
            formantPreserve: true,
            blobs: [makeBlob()],
        });
        const setSpy = vi.spyOn(kneadStore, 'set');

        const cases: Array<{
            label: string;
            existing: KneadClipState;
            projected: ClipKneadState;
            assert: (clip: KneadClipState | undefined) => void;
        }> = [
            {
                label: 'retuneSpeedMs',
                existing: base,
                projected: projectClipKneadState({ ...base, retuneSpeedMs: 55 }),
                assert: (clip) => expect(clip?.retuneSpeedMs).toBe(55),
            },
            {
                label: 'humanizePercent',
                existing: base,
                projected: projectClipKneadState({ ...base, humanizePercent: 75 }),
                assert: (clip) => expect(clip?.humanizePercent).toBe(75),
            },
            {
                label: 'formantPreserve',
                existing: base,
                projected: projectClipKneadState({ ...base, formantPreserve: false }),
                assert: (clip) => expect(clip?.formantPreserve).toBe(false),
            },
            {
                label: 'mismatched existing clipId',
                existing: { ...base, clipId: 'wrong-id' },
                projected: projectClipKneadState(base),
                assert: (clip) => expect(clip?.clipId).toBe('clip-1'),
            },
        ];

        for (const testCase of cases) {
            kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': testCase.existing } });
            setTrackClips([{ id: 'clip-1', kneadState: testCase.projected }]);
            setSpy.mockClear();

            hydrateKneadFromTrackStore();

            expect(setSpy, testCase.label).toHaveBeenCalledTimes(1);
            testCase.assert(kneadStore.value?.clips['clip-1']);
        }
    });

    it('heals corrupted existing per-blob tuning fields even when all pitch fields match', () => {
        const baseBlob = makeBlob({ id: 'blob-1' });
        const baseClip = makeClipState('clip-1', { blobs: [baseBlob] });
        const projected = projectClipKneadState(baseClip);
        const setSpy = vi.spyOn(kneadStore, 'set');

        const corruptions: Array<{
            field: keyof NoteBlob;
            corruptValue: unknown;
            healedValue: number | boolean;
        }> = [
            { field: 'driftPercent', corruptValue: Number.NaN, healedValue: 0 },
            { field: 'vibratoDepthPercent', corruptValue: Number.POSITIVE_INFINITY, healedValue: 0 },
            { field: 'vibratoRateHz', corruptValue: Number.NEGATIVE_INFINITY, healedValue: 0 },
            { field: 'formantShiftCents', corruptValue: Number.NaN, healedValue: 0 },
            { field: 'gainDb', corruptValue: Number.POSITIVE_INFINITY, healedValue: 0 },
            { field: 'muted', corruptValue: 'yes', healedValue: false },
        ];

        for (const corruption of corruptions) {
            const corruptedBlob: NoteBlob = { ...baseBlob, [corruption.field]: corruption.corruptValue };
            kneadStore.set({
                ...defaultKneadState,
                clips: { 'clip-1': makeClipState('clip-1', { blobs: [corruptedBlob] }) },
            });
            setTrackClips([{ id: 'clip-1', kneadState: projected }]);
            setSpy.mockClear();

            hydrateKneadFromTrackStore();

            expect(setSpy, String(corruption.field)).toHaveBeenCalledTimes(1);
            expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.[corruption.field]).toBe(corruption.healedValue);
        }

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']?.blobs[0]).toEqual(baseBlob);
    });

    it('detects single-field pitch updates, pitchCurveCents length changes, and appended or removed blobs', () => {
        const baseBlob = makeBlob({
            id: 'blob-1',
            startTime: 0.25,
            endTime: 0.75,
            pitchCenterCents: 6050,
            originalPitchCenterCents: 6000,
            pitchCurveCents: [-10, 0, 12],
            voicedConfidence: 0.92,
        });
        const baseClip = makeClipState('clip-1', { blobs: [baseBlob] });
        const setSpy = vi.spyOn(kneadStore, 'set');

        const singleFieldUpdates: Array<{
            label: string;
            nextBlob: NoteBlob;
            assert: (blob: NoteBlob | undefined) => void;
        }> = [
            {
                label: 'id',
                nextBlob: { ...baseBlob, id: 'blob-renamed' },
                assert: (blob) => expect(blob?.id).toBe('blob-renamed'),
            },
            {
                label: 'startTime',
                nextBlob: { ...baseBlob, startTime: 0.3 },
                assert: (blob) => expect(blob?.startTime).toBe(0.3),
            },
            {
                label: 'endTime',
                nextBlob: { ...baseBlob, endTime: 0.85 },
                assert: (blob) => expect(blob?.endTime).toBe(0.85),
            },
            {
                label: 'pitchCenterCents',
                nextBlob: { ...baseBlob, pitchCenterCents: 6125 },
                assert: (blob) => expect(blob?.pitchCenterCents).toBe(6125),
            },
            {
                label: 'voicedConfidence',
                nextBlob: { ...baseBlob, voicedConfidence: 0.77 },
                assert: (blob) => expect(blob?.voicedConfidence).toBe(0.77),
            },
            {
                label: 'pitchCurveCents first element changed',
                nextBlob: { ...baseBlob, pitchCurveCents: [-11, 0, 12] },
                assert: (blob) => expect(blob?.pitchCurveCents).toEqual([-11, 0, 12]),
            },
            {
                label: 'pitchCurveCents last element changed',
                nextBlob: { ...baseBlob, pitchCurveCents: [-10, 0, 13] },
                assert: (blob) => expect(blob?.pitchCurveCents).toEqual([-10, 0, 13]),
            },
            {
                label: 'pitchCurveCents appended with shared prefix',
                nextBlob: { ...baseBlob, pitchCurveCents: [-10, 0, 12, 5] },
                assert: (blob) => expect(blob?.pitchCurveCents).toEqual([-10, 0, 12, 5]),
            },
            {
                label: 'pitchCurveCents truncated with shared prefix',
                nextBlob: { ...baseBlob, pitchCurveCents: [-10, 0] },
                assert: (blob) => expect(blob?.pitchCurveCents).toEqual([-10, 0]),
            },
        ];

        for (const update of singleFieldUpdates) {
            kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': baseClip } });
            setTrackClips([
                {
                    id: 'clip-1',
                    kneadState: projectClipKneadState({ ...baseClip, blobs: [update.nextBlob] }),
                },
            ]);
            setSpy.mockClear();

            hydrateKneadFromTrackStore();

            expect(setSpy, update.label).toHaveBeenCalledTimes(1);
            update.assert(kneadStore.value?.clips['clip-1']?.blobs[0]);
        }

        // Appending and removing a trailing blob with identical prefix blobs and settings.
        const secondBlob = makeBlob({ id: 'blob-2', startTime: 1, endTime: 1.5 });
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': baseClip } });
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: projectClipKneadState({ ...baseClip, blobs: [baseBlob, secondBlob] }),
            },
        ]);
        setSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(setSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']?.blobs.map((blob) => blob.id)).toEqual(['blob-1', 'blob-2']);

        // Changing only blobs[1] while clip settings, blobs.length, and blobs[0]
        // stay identical must still trigger hydration and update blobs[1].
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: projectClipKneadState({
                    ...baseClip,
                    blobs: [baseBlob, { ...secondBlob, pitchCenterCents: 6300 }],
                }),
            },
        ]);
        setSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(setSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']?.blobs[1]?.pitchCenterCents).toBe(6300);

        setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(baseClip) }]);
        setSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(setSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']?.blobs.map((blob) => blob.id)).toEqual(['blob-1']);
    });

    it('clones pitchCurveCents so mutating trackStore arrays cannot mutate kneadStore', () => {
        const projected = projectClipKneadState(
            makeClipState('clip-1', {
                blobs: [makeBlob({ id: 'blob-1', pitchCurveCents: [10, 20, 30] })],
            })
        );
        setTrackClips([{ id: 'clip-1', kneadState: projected }]);

        hydrateKneadFromTrackStore();

        const trackCurve = trackStore.value?.tracks[0]?.clips[0]?.kneadState?.blobs[0]?.pitchCurveCents;
        expect(trackCurve).toBeDefined();
        trackCurve![0] = 999;
        trackCurve!.push(40);

        expect(kneadStore.value?.clips['clip-1']?.blobs[0]?.pitchCurveCents).toEqual([10, 20, 30]);
    });

    it('guards against malformed and non-finite fields, preserves existing fallbacks, and filters invalid blob shapes', () => {
        const malformedNumericProjected: ClipKneadState = {
            retuneSpeedMs: Number.NaN,
            humanizePercent: Number.POSITIVE_INFINITY,
            formantPreserve: true,
            blobs: [
                {
                    id: 'blob-good',
                    startTime: 0.1,
                    endTime: 0.6,
                    pitchCenterCents: 6000,
                    originalPitchCenterCents: Number.NaN,
                    pitchCurveCents: [-2, 0, 2],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-start',
                    startTime: Number.NaN,
                    endTime: 1,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-end',
                    startTime: 0.1,
                    endTime: Number.POSITIVE_INFINITY,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-pitch',
                    startTime: 0.1,
                    endTime: 0.5,
                    pitchCenterCents: Number.NEGATIVE_INFINITY,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-confidence',
                    startTime: 0.1,
                    endTime: 0.5,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: Number.NaN,
                },
                {
                    id: 'blob-bad-curve-item',
                    startTime: 0.2,
                    endTime: 0.4,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [1, Number.POSITIVE_INFINITY],
                    voicedConfidence: 0.9,
                },
            ],
        };
        const malformedWithRuntimeShapes = {
            ...malformedNumericProjected,
            blobs: [
                ...malformedNumericProjected.blobs,
                null,
                'not-a-blob',
                {
                    id: 42,
                    startTime: 0.1,
                    endTime: 0.5,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-curve-type',
                    startTime: 0.1,
                    endTime: 0.5,
                    pitchCenterCents: 6000,
                    pitchCurveCents: 'not-an-array',
                    voicedConfidence: 0.9,
                },
                Object.assign([], {
                    id: 'blob-array-record',
                    startTime: 0.1,
                    endTime: 0.5,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                }),
            ],
        } as unknown as ClipKneadState;

        setTrackClips([{ id: 'clip-1', kneadState: malformedWithRuntimeShapes }]);

        hydrateKneadFromTrackStore();

        const hydrated = kneadStore.value?.clips['clip-1'];
        expect(hydrated).toBeDefined();
        expect(hydrated?.retuneSpeedMs).toBe(25);
        expect(hydrated?.humanizePercent).toBe(40);
        expect(hydrated?.blobs.map((blob) => blob.id)).toEqual(['blob-good']);
        expect(hydrated?.blobs[0]?.originalPitchCenterCents).toBe(6000);

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']).toEqual(hydrated);

        // When an existing clip has custom non-default settings, malformed
        // projected scalars must fall back to the existing settings rather than
        // resetting to canonical defaults.
        const customExisting = makeClipState('clip-1', {
            retuneSpeedMs: 72,
            toleranceCents: 44,
            toleranceTimeMs: 16,
            humanizePercent: 18,
            formantPreserve: false,
            blobs: [],
        });
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': customExisting } });
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    blobs: [],
                    retuneSpeedMs: Number.NaN,
                    humanizePercent: Number.POSITIVE_INFINITY,
                    formantPreserve: 'not-a-boolean',
                } as unknown as ClipKneadState,
            },
        ]);

        const fallbackSpy = vi.spyOn(kneadStore, 'set');
        hydrateKneadFromTrackStore();

        expect(fallbackSpy).not.toHaveBeenCalled();
        expect(kneadStore.value?.clips['clip-1']).toEqual(customExisting);

        // Valid boolean formantPreserve updates must still apply cleanly.
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    blobs: [],
                    retuneSpeedMs: 72,
                    humanizePercent: 18,
                    formantPreserve: true,
                },
            },
        ]);
        hydrateKneadFromTrackStore();
        expect(kneadStore.value?.clips['clip-1']?.formantPreserve).toBe(true);

        // A completely malformed kneadState (non-array blobs) must be ignored
        // rather than overwriting an existing valid clip state.
        const beforeMalformed = kneadStore.value?.clips['clip-1'];
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    blobs: 'not-an-array',
                    retuneSpeedMs: 25,
                    humanizePercent: 40,
                    formantPreserve: true,
                } as unknown as ClipKneadState,
            },
        ]);
        fallbackSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(fallbackSpy).not.toHaveBeenCalled();
        expect(kneadStore.value?.clips['clip-1']).toBe(beforeMalformed);

        // Corrupted existing toleranceCents / toleranceTimeMs must heal to
        // canonical defaults even when all projected clip fields match.
        const matchingProjected = projectClipKneadState(makeClipState('clip-1'));
        kneadStore.set({
            ...defaultKneadState,
            clips: { 'clip-1': makeClipState('clip-1', { toleranceCents: Number.NaN }) },
        });
        setTrackClips([{ id: 'clip-1', kneadState: matchingProjected }]);
        fallbackSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']?.toleranceCents).toBe(25);

        kneadStore.set({
            ...defaultKneadState,
            clips: { 'clip-1': makeClipState('clip-1', { toleranceTimeMs: Number.POSITIVE_INFINITY }) },
        });
        setTrackClips([{ id: 'clip-1', kneadState: matchingProjected }]);
        fallbackSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']?.toleranceTimeMs).toBe(30);

        // When both existing and projected clip settings are malformed,
        // hydration must fall back all the way to canonical defaults.
        const corruptedExisting = {
            ...makeClipState('clip-1'),
            retuneSpeedMs: Number.NaN,
            humanizePercent: Number.POSITIVE_INFINITY,
            formantPreserve: 'bad',
        } as unknown as KneadClipState;
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': corruptedExisting } });
        setTrackClips([
            {
                id: 'clip-1',
                kneadState: {
                    blobs: [],
                    retuneSpeedMs: Number.NaN,
                    humanizePercent: Number.NEGATIVE_INFINITY,
                    formantPreserve: 'still-bad',
                } as unknown as ClipKneadState,
            },
        ]);
        fallbackSpy.mockClear();
        hydrateKneadFromTrackStore();

        expect(fallbackSpy).toHaveBeenCalledTimes(1);
        expect(kneadStore.value?.clips['clip-1']).toEqual(makeClipState('clip-1'));

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']).toEqual(makeClipState('clip-1'));
    });

    it('skips prototype-polluting clip IDs, preserves clip-map prototype, and hydrates Object.prototype property names safely', () => {
        const projected = projectClipKneadState(makeClipState('toString', { retuneSpeedMs: 55 }));
        setTrackClips([
            { id: '__proto__', kneadState: projected },
            { id: 'constructor', kneadState: projected },
            { id: 'prototype', kneadState: projected },
            { id: 'toString', kneadState: projected },
        ]);

        hydrateKneadFromTrackStore();

        const clips = kneadStore.value?.clips;
        expect(clips).toBeDefined();
        expect(Object.hasOwn(clips!, '__proto__')).toBe(false);
        expect(Object.hasOwn(clips!, 'constructor')).toBe(false);
        expect(Object.hasOwn(clips!, 'prototype')).toBe(false);
        expect(Object.getPrototypeOf(clips)).toBe(Object.prototype);
        expect(Object.hasOwn(clips!, 'toString')).toBe(true);
        expect(clips!.toString).toEqual(makeClipState('toString', { retuneSpeedMs: 55 }));

        // Even if currentKnead.clips already carries an own enumerable
        // '__proto__' property, merging a hydrated clip must not invoke the
        // Object.prototype.__proto__ setter (as Object.assign would).
        // Detach the fake plain-object CRDT port while poisonedClips is in
        // memory so deferred flush reconciliation cannot write '__proto__'
        // onto Object.prototype via fakeDoc.
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        const poisonedClips: Record<string, KneadClipState> = {
            ['__proto__']: makeClipState('other'),
        };
        kneadStore.set({ ...defaultKneadState, clips: poisonedClips });
        setTrackClips([
            { id: 'clip-1', kneadState: projectClipKneadState(makeClipState('clip-1', { retuneSpeedMs: 60 })) },
        ]);

        hydrateKneadFromTrackStore();

        const nextClips = kneadStore.value?.clips;
        expect(nextClips).not.toBe(poisonedClips);
        expect(Object.getPrototypeOf(nextClips)).toBe(Object.prototype);
        expect(nextClips?.['clip-1']).toEqual(makeClipState('clip-1', { retuneSpeedMs: 60 }));

        kneadStore.set({ ...defaultKneadState, clips: {}, contours: {} });
        flushAutomergeStorageWrites();
        expect(Object.hasOwn(Object.prototype, 'blobs')).toBe(false);
        expect(Object.hasOwn(Object.prototype, 'clipId')).toBe(false);
    });

    it('preserves in-memory-only clips that do not have clip.kneadState in trackStore', () => {
        const sessionOnly = makeClipState('session-only', {
            toleranceCents: 50,
            blobs: [makeBlob({ id: 'transient-blob', driftPercent: 9 })],
        });
        kneadStore.set({ ...defaultKneadState, clips: { 'session-only': sessionOnly } });

        const persistedProjected = projectClipKneadState(makeClipState('persisted', { retuneSpeedMs: 45 }));
        setTrackClips([{ id: 'session-only' }, { id: 'persisted', kneadState: persistedProjected }]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['session-only']).toBe(sessionOnly);
        expect(kneadStore.value?.clips.persisted).toEqual(makeClipState('persisted', { retuneSpeedMs: 45 }));
    });

    it('hydrates multiple changed clips across tracks in one write while preserving unchanged and session-only clips', () => {
        const unchanged = makeClipState('clip-unchanged', {
            toleranceCents: 44,
            blobs: [makeBlob({ id: 'u-1', driftPercent: 11 })],
        });
        const sessionOnly = makeClipState('clip-session-only', {
            toleranceTimeMs: 17,
            blobs: [makeBlob({ id: 's-1', gainDb: -2 })],
        });
        const existingSecond = makeClipState('clip-changed-2', {
            retuneSpeedMs: 25,
            toleranceCents: 38,
            blobs: [makeBlob({ id: 'b-2', vibratoDepthPercent: 22 })],
        });
        const previousClips = {
            'clip-unchanged': unchanged,
            'clip-session-only': sessionOnly,
            'clip-changed-2': existingSecond,
        };
        kneadStore.set({
            ...defaultKneadState,
            clips: previousClips,
        });

        const track1 = makeTrack([
            { id: 'clip-unchanged', kneadState: projectClipKneadState(unchanged) },
            {
                id: 'clip-changed-1',
                kneadState: projectClipKneadState(
                    makeClipState('clip-changed-1', { retuneSpeedMs: 60, blobs: [makeBlob({ id: 'b-1' })] })
                ),
            },
        ]);
        const track2: Track = {
            ...makeTrack([
                {
                    id: 'clip-changed-2',
                    kneadState: projectClipKneadState({ ...existingSecond, retuneSpeedMs: 90 }),
                },
                {
                    id: 'clip-changed-3',
                    kneadState: projectClipKneadState(
                        makeClipState('clip-changed-3', { humanizePercent: 15, formantPreserve: false })
                    ),
                },
            ]),
            id: 'track-2',
            name: 'Harmony',
        };
        trackStore.set({ ...defaultTrackState, tracks: [track1, track2] });

        const setSpy = vi.spyOn(kneadStore, 'set');
        hydrateKneadFromTrackStore();

        expect(setSpy).toHaveBeenCalledTimes(1);
        const clips = kneadStore.value?.clips;
        expect(clips).not.toBe(previousClips);
        expect(Object.hasOwn(previousClips, 'clip-changed-1')).toBe(false);
        expect(previousClips['clip-changed-2']).toBe(existingSecond);
        expect(clips?.['clip-unchanged']).toBe(unchanged);
        expect(clips?.['clip-session-only']).toBe(sessionOnly);
        expect(clips?.['clip-changed-1']).toEqual(
            makeClipState('clip-changed-1', { retuneSpeedMs: 60, blobs: [makeBlob({ id: 'b-1' })] })
        );
        expect(clips?.['clip-changed-2']).toEqual({ ...existingSecond, retuneSpeedMs: 90 });
        expect(clips?.['clip-changed-3']).toEqual(
            makeClipState('clip-changed-3', { humanizePercent: 15, formantPreserve: false })
        );

        // Hydrating from the shared defaultKneadState singleton must never
        // mutate defaultKneadState.clips in place.
        kneadStore.set(defaultKneadState);
        setTrackClips([{ id: 'clip-default', kneadState: projectClipKneadState(makeClipState('clip-default')) }]);
        hydrateKneadFromTrackStore();
        expect(kneadStore.value?.clips).not.toBe(defaultKneadState.clips);
        expect(defaultKneadState.clips).toEqual({});
    });

    it('deduplicates duplicate clip IDs so the last valid clip wins idempotently without losing Knead-only tuning', () => {
        const blobB = makeBlob({
            id: 'blob-b',
            startTime: 1,
            endTime: 1.5,
            pitchCenterCents: 6100,
            originalPitchCenterCents: 6000,
            driftPercent: 18,
            gainDb: 3,
            muted: true,
        });
        kneadStore.set({
            ...defaultKneadState,
            clips: {
                'clip-1': makeClipState('clip-1', {
                    retuneSpeedMs: 25,
                    toleranceCents: 41,
                    blobs: [blobB],
                }),
            },
        });

        const earlierDuplicate: ClipKneadState = {
            retuneSpeedMs: 10,
            humanizePercent: 40,
            formantPreserve: true,
            blobs: [],
        };
        const winningDuplicate: ClipKneadState = {
            retuneSpeedMs: 20,
            humanizePercent: 40,
            formantPreserve: true,
            blobs: [
                {
                    id: 'blob-b',
                    startTime: 1,
                    endTime: 1.5,
                    pitchCenterCents: 6250,
                    pitchCurveCents: [-10, 0, 12],
                    voicedConfidence: 0.92,
                },
            ],
        };
        const trailingMalformedDuplicate = {
            blobs: 'not-an-array',
            retuneSpeedMs: 99,
            humanizePercent: 99,
            formantPreserve: false,
        } as unknown as ClipKneadState;
        const trailingNonRecordDuplicate = 'malformed-knead-state' as unknown as ClipKneadState;
        // An Array carrying an own array `blobs` property is not a plain record
        // (`isRecord` is false) yet satisfies `Array.isArray(x.blobs)` without
        // relying on any prototype pollution.
        const trailingArrayWithBlobs = Object.assign([], { blobs: [] }) as unknown as ClipKneadState;
        setTrackClips([
            { id: 'clip-1', kneadState: earlierDuplicate },
            { id: 'clip-1', kneadState: winningDuplicate },
            { id: 'clip-1', kneadState: trailingMalformedDuplicate },
            { id: 'clip-1', kneadState: trailingNonRecordDuplicate },
            { id: 'clip-1', kneadState: trailingArrayWithBlobs },
        ]);

        const setSpy = vi.spyOn(kneadStore, 'set');
        hydrateKneadFromTrackStore();

        expect(setSpy).toHaveBeenCalledTimes(1);
        const hydrated = kneadStore.value?.clips['clip-1'];
        expect(hydrated?.retuneSpeedMs).toBe(20);
        expect(hydrated?.toleranceCents).toBe(41);
        expect(hydrated?.blobs).toEqual([
            {
                ...blobB,
                pitchCenterCents: 6250,
                originalPitchCenterCents: 6000,
                driftPercent: 18,
                gainDb: 3,
                muted: true,
            },
        ]);

        // Re-hydrating the same unchanged duplicate trackStore must be a no-op.
        setSpy.mockClear();
        hydrateKneadFromTrackStore();
        expect(setSpy).not.toHaveBeenCalled();
    });

    it('ignores inherited prototype clips on kneadStore.clips and writes an own property', () => {
        const inheritedClip = makeClipState('clip-inherited', {
            retuneSpeedMs: 85,
            toleranceCents: 77,
            toleranceTimeMs: 9,
            blobs: [
                makeBlob({
                    id: 'blob-1',
                    driftPercent: 14,
                    gainDb: -6,
                    muted: true,
                }),
            ],
        });
        const inheritedMap = Object.create({ 'clip-inherited': inheritedClip }) as Record<string, KneadClipState>;
        kneadStore.set({ ...defaultKneadState, clips: inheritedMap });

        const projected = projectClipKneadState(
            makeClipState('clip-inherited', {
                retuneSpeedMs: 40,
                blobs: [makeBlob({ id: 'blob-1' })],
            })
        );
        setTrackClips([{ id: 'clip-inherited', kneadState: projected }]);

        hydrateKneadFromTrackStore();

        const nextClips = kneadStore.value?.clips;
        expect(nextClips).toBeDefined();
        expect(nextClips).not.toBe(inheritedMap);
        expect(Object.getPrototypeOf(nextClips)).toBe(Object.prototype);
        expect(Object.hasOwn(inheritedMap, 'clip-inherited')).toBe(false);
        expect(Object.hasOwn(nextClips!, 'clip-inherited')).toBe(true);
        expect(nextClips?.['clip-inherited']).toEqual(
            makeClipState('clip-inherited', {
                retuneSpeedMs: 40,
                toleranceCents: 25,
                toleranceTimeMs: 30,
                blobs: [
                    makeBlob({
                        id: 'blob-1',
                        driftPercent: 0,
                        gainDb: 0,
                        muted: false,
                    }),
                ],
            })
        );
    });

    it('does nothing when trackStore or kneadStore has not been initialized yet', () => {
        const existing = makeClipState('clip-1');
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': existing } });
        trackStore.set(null);

        const setSpy = vi.spyOn(kneadStore, 'set');
        hydrateKneadFromTrackStore();
        expect(setSpy).not.toHaveBeenCalled();

        setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(existing) }]);
        kneadStore.set(null);
        setSpy.mockClear();

        hydrateKneadFromTrackStore();
        expect(setSpy).not.toHaveBeenCalled();
    });

    it('keeps freshly analysed notes when a clip with a cleared note list is projected', async () => {
        kneadClipOperations.configure({
            updateAudio: () => true,
            updateState: () => true,
            findWriteRefusal: () => null,
            captureRootIdentity: () => 'test-root',
        });
        analyzePitchForClip.mockResolvedValue({
            status: 'analyzed',
            contour: {
                points: [0, 10, 20, 30, 40, 50].map((time_ms) => ({
                    time_ms,
                    frequency_hz: 220,
                    confidence: 0.9,
                    voiced: true,
                })),
                sample_rate: 48_000,
                hop_size: 256,
            },
        });
        setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(makeClipState('clip-1')) }]);
        kneadStore.set({ ...defaultKneadState, clips: { 'clip-1': makeClipState('clip-1') }, contours: {} });
        await analyzeClipPitch('clip-1');
        const analysed = kneadStore.value?.clips['clip-1']?.blobs;
        expect(analysed).toHaveLength(1);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs).toEqual(analysed);
    });

    it.each<[string, Partial<NoteBlob>]>([
        ['moved pitch', { pitchCenterCents: 6100 }],
        ['drift', { driftPercent: 10 }],
        ['vibrato depth', { vibratoDepthPercent: 10 }],
        ['vibrato rate', { vibratoRateHz: 5 }],
        ['formant shift', { formantShiftCents: 20 }],
        ['gain', { gainDb: -3 }],
        ['mute', { muted: true }],
    ])('clears a note edited by %s and keeps the untouched one for an empty note list', (_name, edit) => {
        const untouched = makeBlob({ id: 'untouched', pitchCenterCents: 6000 });
        const edited = makeBlob({ id: 'edited', pitchCenterCents: 6000, ...edit });
        kneadStore.set({
            ...defaultKneadState,
            clips: { 'clip-1': makeClipState('clip-1', { blobs: [untouched, edited] }) },
        });
        setTrackClips([{ id: 'clip-1', kneadState: projectClipKneadState(makeClipState('clip-1')) }]);

        hydrateKneadFromTrackStore();

        expect(kneadStore.value?.clips['clip-1']?.blobs).toEqual([untouched]);
    });
});

describe('expandClipKneadState', () => {
    it('returns null without throwing when projected state is null, primitive, array, or lacks a blobs array', () => {
        expect(expandClipKneadState('clip-1', null as unknown as ClipKneadState, undefined)).toBeNull();
        expect(expandClipKneadState('clip-1', 'bad' as unknown as ClipKneadState, undefined)).toBeNull();
        expect(
            expandClipKneadState('clip-1', Object.assign([], { blobs: [] }) as unknown as ClipKneadState, undefined)
        ).toBeNull();
        expect(
            expandClipKneadState(
                'clip-1',
                {
                    blobs: 'not-an-array',
                    retuneSpeedMs: 25,
                    humanizePercent: 40,
                    formantPreserve: true,
                } as unknown as ClipKneadState,
                undefined
            )
        ).toBeNull();
    });
});
