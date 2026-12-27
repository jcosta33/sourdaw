import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Clip, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { findClipWriteRefusal, updateKneadClipAudio, updateKneadClipState } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    redo,
    undo,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultKneadState,
    kneadStore,
    type KneadClipState,
    type NoteBlob,
    type PitchContour,
} from '../../../stores/kneadStore';
import { getPitchHandlers } from '../../getPitchHandlers';
import { kneadClipOperations } from '../../kneadClipOperations';
import { commitPitchEdit } from '../commitPitchEdit';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const mockNotificationEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
};

const commitPitchEditMock = vi.fn();
let testRootIdentity = 'root-a';
const captureTestRootIdentity = (): string => testRootIdentity;

const projectIdentity = vi.hoisted(() => ({ value: 'project-1' as string | undefined }));
vi.mock('#/modules/Project/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/stores')>()),
    getSettledProjectId: () => projectIdentity.value,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    commitPitchEdit: (...args: unknown[]) => commitPitchEditMock(...args),
}));

type PitchEditTestClip = Clip & {
    fileId?: string;
};

function createClip(overrides: Partial<PitchEditTestClip>): PitchEditTestClip {
    return {
        id: 'clip-1',
        trackId: 't1',
        name: 'Clip 1',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function createTrack(overrides: Partial<Track>): Track {
    return {
        id: 't1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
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
        ...overrides,
    };
}

function getFirstClipFileId(): string | undefined {
    const clip = trackStore.value?.tracks[0]?.clips[0];
    if (!clip || !('fileId' in clip)) {
        return undefined;
    }

    if (typeof clip.fileId !== 'string') {
        return undefined;
    }

    return clip.fileId;
}

const contour = { points: [], sample_rate: 44100, hop_size: 256, algorithm: 'pyin' };
const segments = [{ start_time_ms: 0, end_time_ms: 100, shift_semitones: 1 }];
// Distinct from the seeded `kneadState` values on purpose: the payload is what
// the render receives, so a fix that drops the forwarding cannot pass by
// coincidence with a store read (#2058).
const retuneSpeedMs = 40;
const formantPreserve = true;

const storedContour: PitchContour = {
    points: [{ time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true }],
    sample_rate: 48000,
    hop_size: 256,
};

// The clip is seeded with `fileId: 'test.wav'`, so the render writes into the
// app-owned pitch-edit root for this clip and caches it under this id.
const RENDERED_BUFFER_ID = 'rendered-buffer';
const MISSING_CLIP_MESSAGE = "Can't commit the pitch edit: the audio clip is no longer in the project.";
const MISSING_AUDIO_MESSAGE =
    "Can't commit the pitch edit: the clip's audio is missing. It has no source file and no loaded audio.";
const SOURCE_CHANGED_MESSAGE =
    "The pitch edit wasn't committed: the clip's audio changed while it was rendering. Try again.";
const PROJECT_CHANGED_MESSAGE = "The pitch edit wasn't committed: the project changed while it was rendering.";
// Pinned so existing renders of clips with a file keep their names.
const IDENTITY_WITH_FILE = 'pitch-edits/v2/069a7cb0a440576054f9ee0a3b17caeeac12db7388c21b7e9e87ea0f08713fbe.wav';
const OUTPUT_PATH = expect.stringMatching(/^pitch-edits\/v2\/[a-f0-9]{64}\.wav$/);

const storedBlob: NoteBlob = {
    id: 'blob-1',
    startTime: 0,
    endTime: 0.5,
    pitchCenterCents: 6300,
    originalPitchCenterCents: 6000,
    pitchCurveCents: [],
    voicedConfidence: 0.9,
    driftPercent: 0,
    vibratoDepthPercent: 0,
    vibratoRateHz: 0,
    formantShiftCents: 0,
    gainDb: 0,
    muted: false,
};

const storedClipState: KneadClipState = {
    clipId: 'c1',
    blobs: [storedBlob],
    retuneSpeedMs: 25,
    toleranceCents: 0,
    toleranceTimeMs: 0,
    humanizePercent: 40,
    formantPreserve: true,
};

function getFirstClipAudioBufferId(): string | undefined {
    return trackStore.value?.tracks[0]?.clips[0]?.audioBufferId;
}

function commitAction(clipId: string): Extract<AppAction, { type: 'commitPitchEdit' }> {
    return { type: 'commitPitchEdit', payload: { clipId, segments, contour, retuneSpeedMs, formantPreserve } };
}

describe('commitPitchEdit through action dispatch', () => {
    beforeEach(() => {
        testRootIdentity = 'root-a';
        kneadClipOperations.configure({
            updateAudio: updateKneadClipAudio,
            updateState: updateKneadClipState,
            findWriteRefusal: findClipWriteRefusal,
            captureRootIdentity: captureTestRootIdentity,
        });
        fillActionDispatchRegisteredPorts();
        injectDependencies(notifyUser, { eventBus: mockNotificationEventBus });
        vi.clearAllMocks();
        projectIdentity.value = 'project-1';
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getPitchHandlers());
        clearUndoHistory();
        commitPitchEditMock.mockResolvedValue({ renderedAudioBufferId: RENDERED_BUFFER_ID });

        const clipOverrides: Partial<PitchEditTestClip>[] = [
            { id: 'c1', type: 'audio', fileId: 'test.wav', audioBufferId: 'buffer-c1' },
            { id: 'c2', type: 'midi', fileId: undefined },
        ];
        const state = {
            tracks: [
                createTrack({
                    clips: clipOverrides.map((clip) => createClip(clip)),
                }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        } satisfies TrackStoreState;
        trackStore.set(state);
        kneadStore.set({ ...defaultKneadState, contours: { c1: storedContour }, clips: { c1: storedClipState } });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
    });

    it('describes a restoreClipFileId inverse that captures everything the commit consumes', () => {
        expect(getPitchHandlers().commitPitchEdit.describe(commitAction('c1'))).toEqual({
            label: 'Commit Pitch Edit',
            inverseAction: {
                type: 'restoreClipFileId',
                payload: {
                    clipId: 'c1',
                    fileId: 'test.wav',
                    audioBufferId: 'buffer-c1',
                    assetHash: null,
                    blobs: [storedBlob],
                    contour: storedContour,
                },
            },
        });
    });

    it('dispatch renders the edit, swaps the file pointer, and pushes a real undo entry that undo restores', async () => {
        await executeAppAction(commitAction('c1'));

        expect(commitPitchEditMock).toHaveBeenCalledWith({
            inputAudioPath: 'test.wav',
            outputAudioPath: OUTPUT_PATH,
            outputAudioBufferId: expect.stringMatching(/^audio-pitch:pitch-edits\/v2\/[a-f0-9]{64}\.wav$/),
            audioBufferId: 'buffer-c1',
            segments,
            contour,
            // The bake must carry the payload's live settings (#2058): the
            // commit clears the analysis afterwards, so an omitted setting is
            // lost, not corrected later.
            retuneSpeedMs,
            formantPreserve,
        });
        expect(getFirstClipFileId()).toEqual(OUTPUT_PATH);

        expect(undoStore.value?.past).toHaveLength(1);
        // Redo re-dispatches the forward action below, proving this is an action-kind
        // entry that flows through executeAppAction (a callback swap would not re-render).
        expect(undoStore.value?.past[0]?.label).toBe('Commit Pitch Edit');
        expect(undoStore.value?.future).toHaveLength(0);

        await undo();

        expect(getFirstClipFileId()).toBe('test.wav');
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);

        await redo();

        expect(getFirstClipFileId()).toEqual(OUTPUT_PATH);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(0);
        // Redo re-ran the forward render, confirming action-based (not callback) undo.
        expect(commitPitchEditMock).toHaveBeenCalledTimes(2);
    });

    // Playback, export, `collectProjectAudioBufferIds` and the next pitch analysis all
    // resolve a clip's audio through `audioBufferId`; nothing reads `fileId` at all in
    // the browser realm. A commit that moved only the file pointer was therefore
    // inaudible, and the render it produced was referenced by nothing — not even saved
    // with the project.
    it('repoints the clip at the rendered buffer after a successful commit', async () => {
        expect(getFirstClipAudioBufferId()).toBe('buffer-c1');

        await executeAppAction(commitAction('c1'));

        expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);
        expect(getFirstClipFileId()).toEqual(OUTPUT_PATH);
    });

    it('clears the clip pitch contour after a successful commit so the editor gate re-opens', async () => {
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);

        await executeAppAction(commitAction('c1'));

        expect(commitPitchEditMock).toHaveBeenCalled();
        expect(kneadStore.value?.contours.c1).toBeUndefined();
    });

    // The blobs are the live pitch shift the Knead worklet keeps applying. Left
    // standing over freshly baked audio they apply the same shift a second time, and
    // because the editor treats a clip with blobs as already analysed they also hold
    // the analysis gate shut forever — one pitch edit per clip, silently, for good.
    it('clears the clip pitch blobs after a successful commit', async () => {
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);

        await executeAppAction(commitAction('c1'));

        expect(kneadStore.value?.clips.c1?.blobs).toEqual([]);
        // Mirrored onto the clip too: `kneadState` is what persistence and collaboration
        // read, so a Knead-store-only clear would come straight back on the next load.
        expect(trackStore.value?.tracks[0]?.clips[0]?.kneadState?.blobs).toEqual([]);
    });

    it('undo gives back the buffer, the blobs and the contour, not just the file pointer', async () => {
        await executeAppAction(commitAction('c1'));

        expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([]);

        await undo();

        expect(getFirstClipFileId()).toBe('test.wav');
        expect(getFirstClipAudioBufferId()).toBe('buffer-c1');
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(trackStore.value?.tracks[0]?.clips[0]?.kneadState?.blobs.map((blob) => blob.id)).toEqual(['blob-1']);

        await redo();

        expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([]);
        expect(kneadStore.value?.contours.c1).toBeUndefined();
    });

    // The native render needs no cached source buffer, so a clip with no
    // `audioBufferId` can commit on desktop. Undo has to give that absence back:
    // leaving the rendered buffer id on the clip kept it sounding the edit.
    it('undo removes the rendered buffer id from a clip that had none, and redo puts it back', async () => {
        trackStore.set({
            tracks: [createTrack({ clips: [createClip({ id: 'c1', type: 'audio', fileId: 'test.wav' })] })],
            selectedTrackId: 't1',
            ghostClips: [],
        } satisfies TrackStoreState);

        await executeAppAction(commitAction('c1'));

        expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);

        await undo();

        expect(getFirstClipFileId()).toBe('test.wav');
        expect(getFirstClipAudioBufferId()).toBeUndefined();

        await redo();

        expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);
    });

    it('refuses a rendered swap when the source changed during rendering', async () => {
        let finishRender!: (value: { renderedAudioBufferId: string }) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRender = resolve;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
        const state = trackStore.value!;
        const track = state.tracks[0]!;
        trackStore.set({
            ...state,
            tracks: [
                {
                    ...track,
                    clips: track.clips.map((clip) => {
                        if (clip.id !== 'c1') {
                            return clip;
                        }
                        return { ...clip, fileId: 'replacement.wav', audioBufferId: 'replacement-buffer' };
                    }),
                },
            ],
        });
        finishRender({ renderedAudioBufferId: RENDERED_BUFFER_ID });
        await expect(pending).rejects.toThrow();
        expect(getFirstClipFileId()).toBe('replacement.wav');
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('commits the render while preserving an unrelated edit made during rendering', async () => {
        let finishRender!: (value: { renderedAudioBufferId: string }) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRender = resolve;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
        const state = trackStore.value!;
        const track = state.tracks[0]!;
        trackStore.set({
            ...state,
            tracks: [
                {
                    ...track,
                    clips: track.clips.map((clip) =>
                        clip.id === 'c1' ? { ...clip, name: 'renamed while rendering' } : clip
                    ),
                },
            ],
        });
        finishRender({ renderedAudioBufferId: RENDERED_BUFFER_ID });
        await pending;
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            name: 'renamed while rendering',
            fileId: OUTPUT_PATH,
            audioBufferId: RENDERED_BUFFER_ID,
        });
        expect(getFirstClipFileId()).toBe(commitPitchEditMock.mock.calls[0]?.[0].outputAudioPath);
        expect(kneadStore.value?.contours.c1).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('does not compensate onto a replacement when an obsolete render rejects', async () => {
        let rejectRender!: (reason: Error) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectRender = reject;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
        const state = trackStore.value!;
        const track = state.tracks[0]!;
        trackStore.set({
            ...state,
            tracks: [
                {
                    ...track,
                    clips: track.clips.map((clip) => {
                        if (clip.id !== 'c1') {
                            return clip;
                        }
                        return { ...clip, fileId: 'replacement.wav', audioBufferId: 'replacement-buffer' };
                    }),
                },
            ],
        });
        rejectRender(new Error('obsolete render failed'));
        await expect(pending).rejects.toThrow(SOURCE_CHANGED_MESSAGE);
        expect(getFirstClipFileId()).toBe('replacement.wav');
        expect(getFirstClipAudioBufferId()).toBe('replacement-buffer');
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(mockNotificationEventBus.emit).not.toHaveBeenCalled();
    });

    it('refuses a rejected render from a prior root with the same clip source', async () => {
        let rejectRender!: (reason: Error) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectRender = reject;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());

        testRootIdentity = 'root-b';
        const state = trackStore.value!;
        const track = state.tracks[0]!;
        const successorTrackState = {
            ...state,
            tracks: [
                {
                    ...track,
                    clips: track.clips.map((clip) => (clip.id === 'c1' ? { ...clip, name: 'successor clip' } : clip)),
                },
            ],
        };
        trackStore.set(successorTrackState);
        const successorContour = { ...storedContour, sample_rate: 96000 };
        const successorClipState = {
            ...storedClipState,
            blobs: [{ ...storedBlob, id: 'successor-blob' }],
            retuneSpeedMs: 80,
        };
        const successorKneadState = {
            ...defaultKneadState,
            contours: { c1: successorContour },
            clips: { c1: successorClipState },
        };
        kneadStore.set(successorKneadState);
        const historyBefore = structuredClone(undoStore.value);

        rejectRender(new Error('obsolete render failed'));
        await expect(pending).rejects.toMatchObject({
            name: 'AppActionConflictError',
            reason: PROJECT_CHANGED_MESSAGE,
        });
        expect(trackStore.value).toEqual(successorTrackState);
        expect(getFirstClipFileId()).toBe('test.wav');
        expect(getFirstClipAudioBufferId()).toBe('buffer-c1');
        expect(kneadStore.value).toEqual(successorKneadState);
        expect(undoStore.value).toEqual(historyBefore);
        expect(mockNotificationEventBus.emit).not.toHaveBeenCalled();
    });

    it('refuses a render from a prior root even when the new clip has the same source', async () => {
        let finishRender!: (value: { renderedAudioBufferId: string }) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRender = resolve;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
        testRootIdentity = 'root-b';
        const newContour = { ...storedContour, sample_rate: 96000 };
        kneadStore.set({ ...defaultKneadState, contours: { c1: newContour }, clips: { c1: storedClipState } });
        finishRender({ renderedAudioBufferId: RENDERED_BUFFER_ID });
        await expect(pending).rejects.toThrow(PROJECT_CHANGED_MESSAGE);
        expect(getFirstClipFileId()).toBe('test.wav');
        expect(getFirstClipAudioBufferId()).toBe('buffer-c1');
        expect(kneadStore.value?.contours.c1).toEqual(newContour);
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    describe('on a protected or vanished clip', () => {
        const LOCKED_REASON = 'Clip "Clip 1" (c1) on track "Track 1" is locked';
        const FROZEN_REASON = 'Track "Track 1" is frozen';

        function patchTrack(patch: Partial<Track>): void {
            const state = trackStore.value!;
            trackStore.set({ ...state, tracks: [{ ...state.tracks[0]!, ...patch }] });
        }

        function lockClip(): void {
            const clips = trackStore.value!.tracks[0]!.clips;
            patchTrack({ clips: clips.map((clip) => (clip.id === 'c1' ? { ...clip, locked: true } : clip)) });
        }

        function freezeTrack(): void {
            patchTrack({ frozen: true });
        }

        function removeClip(): void {
            const clips = trackStore.value!.tracks[0]!.clips;
            patchTrack({ clips: clips.filter((clip) => clip.id !== 'c1') });
        }

        function replaceProject(): void {
            testRootIdentity = 'root-b';
        }

        async function holdRender(): Promise<{ pending: Promise<void>; finish: () => void }> {
            let finishRender!: (value: { renderedAudioBufferId: string }) => void;
            commitPitchEditMock.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        finishRender = resolve;
                    })
            );
            const pending = executeAppAction(commitAction('c1'));
            await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
            return { pending, finish: () => finishRender({ renderedAudioBufferId: RENDERED_BUFFER_ID }) };
        }

        it.each([
            ['a locked clip', lockClip, LOCKED_REASON],
            ['a clip on a frozen track', freezeTrack, FROZEN_REASON],
        ])('refuses %s before rendering and changes nothing', async (_label, protect, reason) => {
            protect();
            const before = trackStore.value;

            await expect(executeAppAction(commitAction('c1'))).rejects.toMatchObject({ reason });

            expect(commitPitchEditMock).not.toHaveBeenCalled();
            expect(trackStore.value).toBe(before);
            expect(kneadStore.value?.contours.c1).toEqual(storedContour);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        it.each([
            ['a locked clip', lockClip, LOCKED_REASON],
            ['a clip on a frozen track', freezeTrack, FROZEN_REASON],
        ])(
            'refuses a one-element batch for %s before rendering and changes nothing',
            async (_label, protect, reason) => {
                protect();
                const before = trackStore.value;

                const result = await executeAppActionBatch([commitAction('c1')]);

                expect(result).toEqual({
                    status: 'conflicted',
                    reason: `Action conflicts with current project state: commitPitchEdit: ${reason}`,
                    actions: [],
                });
                expect(commitPitchEditMock).not.toHaveBeenCalled();
                expect(trackStore.value).toBe(before);
                expect(kneadStore.value?.contours.c1).toEqual(storedContour);
                expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);
                expect(undoStore.value?.past).toHaveLength(0);
            }
        );

        it('warns once, naming the protection, when a person commits a locked clip', async () => {
            lockClip();

            await executeUserAppAction(commitAction('c1'));

            expect(mockNotificationEventBus.emit).toHaveBeenCalledExactlyOnceWith('ui.notify', {
                message: `Commit pitch edit was refused: ${LOCKED_REASON}.`,
                level: 'warning',
            });
        });

        it.each([
            ['the clip is locked', lockClip, `The pitch edit wasn't committed: ${LOCKED_REASON}.`],
            ['the track is frozen', freezeTrack, `The pitch edit wasn't committed: ${FROZEN_REASON}.`],
            ['the clip is deleted', removeClip, MISSING_CLIP_MESSAGE],
            ['the project is replaced', replaceProject, PROJECT_CHANGED_MESSAGE],
        ])('writes nothing and says why when %s during rendering', async (_label, change, reason) => {
            const { pending, finish } = await holdRender();
            change();
            const changed = trackStore.value;

            finish();

            await expect(pending).rejects.toMatchObject({ reason });
            expect(trackStore.value).toBe(changed);
            expect(kneadStore.value?.contours.c1).toEqual(storedContour);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        it('undoes a commit on a clip locked afterwards, and redo applies it again', async () => {
            await executeAppAction(commitAction('c1'));
            lockClip();

            await undo();

            expect(getFirstClipFileId()).toBe('test.wav');
            expect(getFirstClipAudioBufferId()).toBe('buffer-c1');

            await redo();

            expect(getFirstClipAudioBufferId()).toBe(RENDERED_BUFFER_ID);
            expect(trackStore.value?.tracks[0]?.clips[0]?.locked).toBe(true);
        });
    });

    it('refuses an inverse for a non-audio target without clearing its analysis', async () => {
        kneadStore.set({
            ...defaultKneadState,
            contours: { c2: storedContour },
            clips: { c2: { ...storedClipState, clipId: 'c2' } },
        });
        const before = trackStore.value;
        await expect(
            executeAppAction({
                type: 'restoreClipFileId',
                payload: { clipId: 'c2', fileId: 'old.wav', audioBufferId: null, blobs: [] },
            })
        ).rejects.toThrow();
        expect(trackStore.value).toBe(before);
        expect(kneadStore.value?.contours.c2).toEqual(storedContour);
        expect(kneadStore.value?.clips.c2?.blobs).toEqual([storedBlob]);
    });

    it('keeps the clip pitch contour when the render fails', async () => {
        commitPitchEditMock.mockRejectedValueOnce(new Error('test error'));

        await expect(executeAppAction(commitAction('c1'))).rejects.toThrow('test error');

        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
    });

    it('notifies the user and records no undo entry when the render fails', async () => {
        commitPitchEditMock.mockRejectedValueOnce(new Error('test error'));

        await expect(executeAppAction(commitAction('c1'))).rejects.toThrow('test error');

        expect(logger.error).toHaveBeenCalledWith(new Error('test error'));
        expect(mockNotificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
            message: 'Failed to commit pitch edit',
            level: 'error',
        });
        expect(getFirstClipFileId()).toBe('test.wav');
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each([
        ['a non-audio clip', 'c2'],
        ['a missing clip', 'missing'],
    ])('tells the user and records no history for %s', async (_label, clipId) => {
        await executeAppAction(commitAction(clipId));

        expect(commitPitchEditMock).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(mockNotificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
            message: MISSING_CLIP_MESSAGE,
            level: 'warning',
        });
    });

    it('tells the user and records no history when there are no tracks', async () => {
        trackStore.set(null);

        await executeAppAction(commitAction('c1'));

        expect(commitPitchEditMock).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(mockNotificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
            message: MISSING_CLIP_MESSAGE,
            level: 'warning',
        });
    });
});

describe('commitPitchEdit on a clip with no source file', () => {
    const residentBuffers = new Set<string>();

    function seedClip(overrides: Partial<PitchEditTestClip>): void {
        trackStore.set({
            tracks: [
                createTrack({
                    clips: [
                        createClip({
                            id: 'c1',
                            audioBufferId: 'buffer-c1',
                            kneadState: {
                                blobs: [
                                    {
                                        id: storedBlob.id,
                                        startTime: storedBlob.startTime,
                                        endTime: storedBlob.endTime,
                                        pitchCenterCents: storedBlob.pitchCenterCents,
                                        originalPitchCenterCents: storedBlob.originalPitchCenterCents,
                                        pitchCurveCents: [],
                                        voicedConfidence: storedBlob.voicedConfidence,
                                    },
                                ],
                                retuneSpeedMs: 25,
                                humanizePercent: 40,
                                formantPreserve: true,
                            },
                            ...overrides,
                        }),
                    ],
                }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        } satisfies TrackStoreState);
    }

    function readClip(): Clip {
        const clip = trackStore.value?.tracks[0]?.clips[0];
        if (!clip) {
            throw new Error('Expected the seeded clip');
        }
        return clip;
    }

    beforeEach(() => {
        testRootIdentity = 'root-a';
        kneadClipOperations.configure({
            updateAudio: updateKneadClipAudio,
            updateState: updateKneadClipState,
            findWriteRefusal: findClipWriteRefusal,
            captureRootIdentity: captureTestRootIdentity,
        });
        fillActionDispatchRegisteredPorts();
        injectDependencies(notifyUser, { eventBus: mockNotificationEventBus });
        vi.clearAllMocks();
        projectIdentity.value = 'project-1';
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getPitchHandlers());
        clearUndoHistory();
        commitPitchEditMock.mockResolvedValue({ renderedAudioBufferId: RENDERED_BUFFER_ID });
        residentBuffers.clear();
        residentBuffers.add('buffer-c1');
        vi.spyOn(audioBufferCache, 'has').mockImplementation((id) => residentBuffers.has(id));
        seedClip({});
        kneadStore.set({ ...defaultKneadState, contours: { c1: storedContour }, clips: { c1: storedClipState } });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        // A queued one-off render that no case consumed must not hang a later case.
        commitPitchEditMock.mockReset();
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
    });

    it.each<[string, Partial<PitchEditTestClip>]>([
        ['imported', {}],
        ['recorded', { audioBufferId: 'rec-take' }],
        ['trimmed with an offset', { startBeat: 2, endBeat: 3, audioOffsetBeats: 1.5 }],
        ['looped', { endBeat: 16, loopEnabled: true, loopLength: 4, loopOriginBeat: 0 }],
        ['stretched', { stretchMode: 'repitch', stretchRatio: 1.5 }],
    ])('repoints only the buffer of a %s clip, and undo and redo are exact', async (_kind, overrides) => {
        seedClip({ assetHash: 'original-hash', ...overrides });
        residentBuffers.add(readClip().audioBufferId!);
        const before = structuredClone(readClip());

        await executeAppAction(commitAction('c1'));

        const { assetHash: _originalHash, ...unhashed } = before;
        const committed = { ...unhashed, audioBufferId: RENDERED_BUFFER_ID, kneadState: expect.anything() };
        expect(readClip()).toEqual(committed);
        expect('fileId' in readClip()).toBe(false);
        expect('assetHash' in readClip()).toBe(false);
        expect(commitPitchEditMock.mock.calls[0]?.[0].inputAudioPath).toBeUndefined();

        await undo();

        expect(readClip()).toStrictEqual(before);

        await redo();

        expect(readClip()).toEqual(committed);
        expect('fileId' in readClip()).toBe(false);
        expect('assetHash' in readClip()).toBe(false);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(commitPitchEditMock).toHaveBeenCalledTimes(2);
    });

    it('drops the asset hash of a clip that has a file, and undo restores it', async () => {
        seedClip({ fileId: 'test.wav', assetHash: 'original-hash' });

        await executeAppAction(commitAction('c1'));

        expect('assetHash' in readClip()).toBe(false);

        await undo();

        expect(readClip().assetHash).toBe('original-hash');
    });

    it('records that the clip had no file in the inverse', () => {
        expect(getPitchHandlers().commitPitchEdit.describe(commitAction('c1'))).toMatchObject({
            inverseAction: { payload: { fileId: null, audioBufferId: 'buffer-c1', assetHash: null } },
        });
    });

    it('records the asset hash of the original audio in the inverse', () => {
        seedClip({ assetHash: 'original-hash' });

        expect(getPitchHandlers().commitPitchEdit.describe(commitAction('c1'))).toMatchObject({
            inverseAction: { payload: { assetHash: 'original-hash' } },
        });
    });

    it.each<[string, Partial<PitchEditTestClip>]>([
        ['has no buffer id', { audioBufferId: undefined }],
        ['names a buffer that is not loaded', { audioBufferId: 'buffer-gone' }],
    ])('refuses visibly when the clip %s', async (_label, overrides) => {
        seedClip(overrides);
        const before = trackStore.value;

        await executeAppAction(commitAction('c1'));

        expect(commitPitchEditMock).not.toHaveBeenCalled();
        expect(trackStore.value).toBe(before);
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(kneadStore.value?.clips.c1?.blobs).toEqual([storedBlob]);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(mockNotificationEventBus.emit).toHaveBeenCalledExactlyOnceWith('ui.notify', {
            message: MISSING_AUDIO_MESSAGE,
            level: 'warning',
        });
    });

    it.each<[string, Partial<PitchEditTestClip>]>([
        ['its buffer is replaced', { audioBufferId: 'replacement-buffer' }],
        ['it gains a source file', { fileId: 'relinked.wav' }],
    ])('refuses the rendered swap when %s during rendering', async (_label, change) => {
        let finishRender!: (value: { renderedAudioBufferId: string }) => void;
        commitPitchEditMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finishRender = resolve;
                })
        );
        const pending = executeAppAction(commitAction('c1'));
        await vi.waitFor(() => expect(commitPitchEditMock).toHaveBeenCalledOnce());
        seedClip(change);
        const replaced = trackStore.value;

        finishRender({ renderedAudioBufferId: RENDERED_BUFFER_ID });

        await expect(pending).rejects.toMatchObject({ reason: SOURCE_CHANGED_MESSAGE });
        expect(trackStore.value).toBe(replaced);
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    async function outputFor(overrides: Partial<PitchEditTestClip>): Promise<string> {
        seedClip(overrides);
        commitPitchEditMock.mockClear();
        await executeAppAction(commitAction('c1'));
        return commitPitchEditMock.mock.calls[0]?.[0].outputAudioPath;
    }

    it('keeps the output identity of a clip that has a file', async () => {
        expect(await outputFor({ fileId: 'test.wav' })).toBe(IDENTITY_WITH_FILE);
    });

    it('derives one output per source when there is no file', async () => {
        residentBuffers.add('buffer-other');

        const first = await outputFor({});

        expect(first).toEqual(OUTPUT_PATH);
        expect(await outputFor({})).toBe(first);
        expect(await outputFor({ audioBufferId: 'buffer-other' })).not.toBe(first);
        expect(await outputFor({ fileId: 'test.wav' })).not.toBe(first);
    });
});

// Audit CC-10 — `commitPitchEdit` writes the clip's new file pointer and drops
// the stale contour AFTER `await renderPitchEdit`. Those writes used to run
// outside the action's storage transaction: they got their own commit owner and
// their own animation frame, so the action's commit did not carry them and the
// action's abort did not discard them. A render that succeeded left the clip
// pointing at the rendered file even when the action it belonged to was rolled
// back.
describe('commitPitchEdit storage transaction scope (audit CC-10)', () => {
    let doc: Record<string, unknown>;
    let mutations: number;

    beforeEach(() => {
        testRootIdentity = 'root-a';
        kneadClipOperations.configure({
            updateAudio: updateKneadClipAudio,
            updateState: updateKneadClipState,
            findWriteRefusal: findClipWriteRefusal,
            captureRootIdentity: captureTestRootIdentity,
        });
        fillActionDispatchRegisteredPorts();
        injectDependencies(notifyUser, { eventBus: mockNotificationEventBus });
        vi.clearAllMocks();
        projectIdentity.value = 'project-1';
        clearHandlerRegistry();
        registerHandlerMap(getPitchHandlers());
        clearUndoHistory();
        commitPitchEditMock.mockResolvedValue({ renderedAudioBufferId: RENDERED_BUFFER_ID });

        doc = {};
        mutations = 0;
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutations += 1;
            },
        });

        // Earlier port-less writes leave a deferred baseline that swallows this case's same-value contour write.
        resetAutomergeStorageProjections('root');
        trackStore.set({
            tracks: [
                createTrack({
                    clips: [createClip({ id: 'c1', type: 'audio', fileId: 'test.wav', audioBufferId: 'buffer-c1' })],
                }),
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        } satisfies TrackStoreState);
        kneadStore.set({ ...defaultKneadState, contours: { c1: storedContour }, clips: { c1: storedClipState } });

        // Commit the seed so the transaction below starts from a persisted
        // baseline rather than from pending writes.
        flushAutomergeStorageWrites();
        mutations = 0;
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
    });

    it('discards the rendered file pointer and the contour drop when the action aborts', async () => {
        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            commitPitchEdit({ clipId: 'c1', segments, contour, retuneSpeedMs, formantPreserve })
        );
        if (transaction.status !== 'returned') {
            throw transaction.error;
        }
        await transaction.value;

        transaction.abort();
        flushAutomergeStorageWrites();

        // The render happened, but the action was rolled back — so neither
        // post-render write may survive it.
        expect(commitPitchEditMock).toHaveBeenCalledOnce();
        expect(getFirstClipFileId()).toBe('test.wav');
        expect(kneadStore.value?.contours.c1).toEqual(storedContour);
        expect(mutations).toBe(0);
    });

    it('carries both post-render writes in the action’s own single change', async () => {
        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            commitPitchEdit({ clipId: 'c1', segments, contour, retuneSpeedMs, formantPreserve })
        );
        if (transaction.status !== 'returned') {
            throw transaction.error;
        }
        await transaction.value;

        transaction.commit();

        // One change for the whole action: the clip swap and the contour drop
        // share it, rather than landing later on their own frame.
        expect(mutations).toBe(1);
        expect(getFirstClipFileId()).toEqual(OUTPUT_PATH);
        expect(kneadStore.value?.contours.c1).toBeUndefined();
    });
});

// #3406 — the native commit writes through `resolve_writable_file_path`, which
// checks an absolute destination against the user's grants. A desktop
// open-file pick grants the picked file for reading only (#3404), so an output
// derived beside the source (`<source>_pitch.wav`) was refused with
// `Path is outside allowed native file roots` and the WASM fallback became the
// only renderer that could succeed. The output must live in a directory the
// app owns: a relative path is the renderer's spelling for the app's own
// scratch root, writable without any grant.
describe('commitPitchEdit native output path (#3406)', () => {
    function seedClips(clips: Partial<PitchEditTestClip>[]): void {
        trackStore.set({
            tracks: [createTrack({ clips: clips.map((clip) => createClip(clip)) })],
            selectedTrackId: 't1',
            ghostClips: [],
        } satisfies TrackStoreState);
    }

    function receivedOutputPath(callIndex: number): string {
        const call = commitPitchEditMock.mock.calls[callIndex]?.[0];
        if (!call || typeof call.outputAudioPath !== 'string') {
            throw new Error('Expected the render to receive an output path');
        }
        return call.outputAudioPath;
    }

    beforeEach(() => {
        testRootIdentity = 'root-a';
        kneadClipOperations.configure({
            updateAudio: updateKneadClipAudio,
            updateState: updateKneadClipState,
            findWriteRefusal: findClipWriteRefusal,
            captureRootIdentity: captureTestRootIdentity,
        });
        fillActionDispatchRegisteredPorts();
        injectDependencies(notifyUser, { eventBus: mockNotificationEventBus });
        vi.clearAllMocks();
        projectIdentity.value = 'project-1';
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getPitchHandlers());
        clearUndoHistory();
        commitPitchEditMock.mockResolvedValue({ renderedAudioBufferId: RENDERED_BUFFER_ID });
        kneadStore.set({ ...defaultKneadState, contours: {}, clips: {} });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
    });

    // The deciding oracle: a source picked through a desktop open-file dialog
    // sits under a read-only single-file grant, and the old beside-source
    // derivation produced exactly that refused absolute destination.
    it('writes the render under the app-owned root, not beside a picked source', async () => {
        seedClips([{ id: 'c1', type: 'audio', fileId: '/Users/x/Music/vocal.wav', audioBufferId: 'buffer-c1' }]);

        await executeAppAction(commitAction('c1'));

        expect(receivedOutputPath(0)).toEqual(OUTPUT_PATH);
        expect(getFirstClipFileId()).toEqual(OUTPUT_PATH);
    });

    it('derives the same output for every peer replaying the action, undo and redo alike', async () => {
        seedClips([{ id: 'c1', type: 'audio', fileId: '/Users/x/Music/vocal.wav', audioBufferId: 'buffer-c1' }]);

        await executeAppAction(commitAction('c1'));
        const firstRenderPath = receivedOutputPath(0);

        await undo();
        await redo();

        expect(commitPitchEditMock).toHaveBeenCalledTimes(2);
        expect(receivedOutputPath(1)).toBe(firstRenderPath);
    });

    it('accumulates a distinct output per successive commit on the same clip', async () => {
        // The fileId a previous commit left behind: the next render must not
        // reuse it, or a redo of the earlier commit would overwrite the later
        // render's buffer.
        seedClips([{ id: 'c1', type: 'audio', fileId: 'pitch-edits/c1/vocal_pitch.wav', audioBufferId: 'buffer-c1' }]);

        await executeAppAction(commitAction('c1'));

        expect(receivedOutputPath(0)).toEqual(OUTPUT_PATH);
        expect(receivedOutputPath(0)).not.toBe('pitch-edits/c1/vocal_pitch.wav');
    });

    it('isolates projects and unsafe source components while preserving deterministic replay', async () => {
        seedClips([{ id: '../c1', type: 'audio', fileId: '../../vocal.wav' }]);
        await executeAppAction(commitAction('../c1'));
        const first = receivedOutputPath(0);
        expect(first).toEqual(OUTPUT_PATH);
        await undo();
        projectIdentity.value = 'project-2';
        await executeAppAction(commitAction('../c1'));
        expect(receivedOutputPath(1)).toEqual(OUTPUT_PATH);
        expect(receivedOutputPath(1)).not.toBe(first);
    });

    it('derives the same identity after JSON serialization removes an undefined optional algorithm', async () => {
        seedClips([{ id: 'c1', type: 'audio', fileId: 'vocal.wav' }]);
        const action = {
            ...commitAction('c1'),
            payload: { ...commitAction('c1').payload, contour: { ...contour, algorithm: undefined } },
        };
        await executeAppAction(action);
        const first = receivedOutputPath(0);
        await undo();
        expect(action.payload.contour).toHaveProperty('algorithm', undefined);
        const serializedAction = JSON.stringify(action);
        const parsedAction: ReturnType<typeof commitAction> = JSON.parse(serializedAction);
        expect(parsedAction.payload.contour).not.toHaveProperty('algorithm');
        await executeAppAction(parsedAction);
        expect(receivedOutputPath(1)).toBe(first);
    });

    it('fails before rendering when project identity is unavailable', async () => {
        seedClips([{ id: 'c1', type: 'audio', fileId: 'vocal.wav' }]);
        projectIdentity.value = undefined;
        await expect(executeAppAction(commitAction('c1'))).rejects.toThrow('settled project identity');
        expect(commitPitchEditMock).not.toHaveBeenCalled();
        expect(getFirstClipFileId()).toBe('vocal.wav');
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('keeps same-named sources on different clips from overwriting each other', async () => {
        seedClips([
            { id: 'c1', type: 'audio', fileId: '/a/vocal.wav', audioBufferId: 'buffer-c1' },
            { id: 'c2', type: 'audio', fileId: '/b/vocal.wav', audioBufferId: 'buffer-c2' },
        ]);

        await executeAppAction(commitAction('c1'));
        await executeAppAction(commitAction('c2'));

        expect(receivedOutputPath(0)).toEqual(OUTPUT_PATH);
        expect(receivedOutputPath(1)).toEqual(OUTPUT_PATH);
        expect(receivedOutputPath(1)).not.toBe(receivedOutputPath(0));
    });
});
