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
import { hydrateKneadFromTrackStore } from '../hydrateKneadFromTrackStore';
import { projectClipKneadState } from '../projectClipKneadState';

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
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        armed: false,
        devices: [],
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

    it('guards against malformed and non-finite fields so hydrated clips survive CRDT sanitization', () => {
        const malformedProjected = {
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
                    id: 'blob-bad-time',
                    startTime: Number.NaN,
                    endTime: 1,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [0],
                    voicedConfidence: 0.9,
                },
                {
                    id: 'blob-bad-curve',
                    startTime: 0.2,
                    endTime: 0.4,
                    pitchCenterCents: 6000,
                    pitchCurveCents: [1, Number.POSITIVE_INFINITY],
                    voicedConfidence: 0.9,
                },
            ],
        } as unknown as ClipKneadState;

        setTrackClips([{ id: 'clip-1', kneadState: malformedProjected }]);

        hydrateKneadFromTrackStore();

        const hydrated = kneadStore.value?.clips['clip-1'];
        expect(hydrated).toBeDefined();
        expect(hydrated?.retuneSpeedMs).toBe(25);
        expect(hydrated?.humanizePercent).toBe(40);
        expect(hydrated?.blobs.map((blob) => blob.id)).toEqual(['blob-good']);
        expect(hydrated?.blobs[0]?.originalPitchCenterCents).toBe(6000);

        reloadKneadFromCrdtDoc();
        expect(kneadStore.value?.clips['clip-1']).toEqual(hydrated);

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
        const setSpy = vi.spyOn(kneadStore, 'set');
        hydrateKneadFromTrackStore();

        expect(setSpy).not.toHaveBeenCalled();
        expect(kneadStore.value?.clips['clip-1']).toBe(beforeMalformed);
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
});
