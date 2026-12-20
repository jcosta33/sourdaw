import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    compileVersionedCommandBatchEnvelope,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    redo,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { arrangementStore, defaultArrangementId } from '#/modules/Project/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

const SAMPLE_RATE = 48_000;
const FRAMES = 96_000;

function createFakeBuffer(frames = FRAMES): AudioBuffer {
    const channel = Float32Array.from({ length: frames }, (_, index) => index);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the reverse reads only these members
    return {
        length: frames,
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        duration: frames / SAMPLE_RATE,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function readClip(clipId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

function reverseAction(clipId: string, reversedBufferId?: string): AppAction {
    return {
        type: 'reverseClip',
        payload: reversedBufferId === undefined ? { clipId } : { clipId, reversedBufferId },
    };
}

/** The action batch route runs the handler's own validation before anything is written. */
function reverseThroughBatch(clipId: string, reversedBufferId?: string) {
    return executeAppActionBatch([reverseAction(clipId, reversedBufferId)]);
}

/** Reverse clip has no executable descriptor (#7980), so an agent's versioned command batch naming it cannot compile. */
function compileThroughEnvelope(clipId: string) {
    const baseRevision = captureProjectRevision();
    return compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: 'batch-envelope',
        commands: [
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action: reverseAction(clipId),
                    normalizedProjectRevision: baseRevision,
                })
            ),
        ],
        intent: 'Reverse a clip',
        mode: 'commit',
        projectId: 'project-envelope',
        runId: 'run-envelope',
    });
}

type BatchResult = Awaited<ReturnType<typeof reverseThroughBatch>>;

/** The status, and the refusal reason when the route gave one, without the executed actions around them. */
function outcomeOf(result: BatchResult): { status: string; reason?: string } {
    return 'reason' in result ? { status: result.status, reason: result.reason } : { status: result.status };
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
                    ClipDummy.create({ id: 'verse', trackId: 'audio-1', name: 'Verse', audioBufferId: 'loaded' }),
                    ClipDummy.create({
                        id: 'locked',
                        trackId: 'audio-1',
                        name: 'Locked',
                        audioBufferId: 'loaded',
                        locked: true,
                    }),
                    ClipDummy.create({
                        id: 'locked-own',
                        trackId: 'audio-1',
                        name: 'Locked Own',
                        audioBufferId: 'locked-buf',
                        locked: true,
                    }),
                    ClipDummy.create({ id: 'unloaded', trackId: 'audio-1', audioBufferId: 'unloaded' }),
                    ClipDummy.create({ id: 'other', trackId: 'audio-1', name: 'Other', audioBufferId: 'foreign' }),
                    ClipDummy.create({ id: 'evicted', trackId: 'audio-1', name: 'Evicted', audioBufferId: 'dangling' }),
                    ClipDummy.create({
                        id: 'looped',
                        trackId: 'audio-1',
                        audioBufferId: 'loaded',
                        loopEnabled: true,
                        loopLength: 3,
                        audioOffsetSeconds: 0.5,
                    }),
                    ClipDummy.create({
                        id: 'looped-repeat',
                        trackId: 'audio-1',
                        name: 'Looped Repeat',
                        audioBufferId: 'loaded-10s',
                        startBeat: 0,
                        endBeat: 4,
                        audioOffsetSeconds: 0,
                        loopEnabled: true,
                        loopLength: 1,
                        loopOriginBeat: 0,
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
                    }),
                ],
            }),
            TrackDummy.create({
                id: 'midi-1',
                name: 'MIDI 1',
                kind: 'midi',
                clips: [ClipDummy.create({ id: 'notes', trackId: 'midi-1', type: 'midi', audioBufferId: undefined })],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

describe('reverseClip command routes', () => {
    beforeEach(() => {
        Container.clear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        vi.stubGlobal('AudioBuffer', function (options?: { length?: number }) {
            return createFakeBuffer(options?.length);
        });
        configureAutomergeStoragePort(null);
        arrangementStore.set({
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: defaultArrangementId,
        });
        resetCrdtProjectAuthority('reverse clip batch route');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        cacheAudioBuffer({ buffer: createFakeBuffer(), bufferId: 'loaded' });
        cacheAudioBuffer({ buffer: createFakeBuffer(), bufferId: 'foreign' });
        cacheAudioBuffer({ buffer: createFakeBuffer(10 * SAMPLE_RATE), bufferId: 'loaded-10s' });
        seedProject();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        arrangementStore.set({
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: defaultArrangementId,
        });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    describe('reverseClip through the action batch route', () => {
        it('is refused by the versioned envelope route, writing nothing', () => {
            const before = JSON.stringify(trackStore.value);

            expect(() => compileThroughEnvelope('verse')).toThrow(NOT_DETERMINISTIC);
            expect(JSON.stringify(trackStore.value)).toBe(before);
        });

        it('reverses an audio clip onto a buffer minted for the command', async () => {
            const result = await reverseThroughBatch('verse');

            expect(outcomeOf(result)).toEqual({ status: 'committed' });
            expect(readClip('verse')).toMatchObject({ name: 'Verse (reversed)' });
            expect(readClip('verse')?.audioBufferId).toMatch(/^reversed-command-/);
        });

        it.each([
            ['a clip that does not exist', 'ghost', 'Clip "ghost" does not exist'],
            ['a locked clip', 'locked', 'Clip "Locked" on track "Audio 1" is locked'],
            ['a clip on a frozen track', 'frozen-clip', 'Track "Frozen Audio" is frozen'],
            ['a MIDI clip', 'notes', 'Clip "notes" is not an audio clip with audio to reverse'],
            ['a looping clip', 'looped', 'Clip "looped" cannot be mirrored while it loops'],
            ['a clip whose audio is not loaded', 'unloaded', 'The audio of clip "unloaded" is not loaded'],
        ])('refuses to reverse %s and writes nothing', async (_name, clipId, reason) => {
            const before = JSON.stringify(trackStore.value);

            const result = await reverseThroughBatch(clipId);

            expect(outcomeOf(result)).toEqual({ status: 'conflicted', reason: expect.stringContaining(reason) });
            expect(JSON.stringify(trackStore.value)).toBe(before);
        });

        it.each([
            ['the clip’s own buffer', 'verse', 'loaded'],
            ['another clip’s buffer', 'verse', 'foreign'],
        ])(
            'refuses a supplied reversed buffer id naming %s, leaving the cache and clip unchanged',
            async (_name, clipId, bufferId) => {
                const cachedBefore = getCachedAudioBuffer({ bufferId });
                const clipBefore = JSON.stringify(readClip(clipId));

                const result = await reverseThroughBatch(clipId, bufferId);

                expect(outcomeOf(result)).toEqual({
                    status: 'conflicted',
                    reason: expect.stringContaining(`Audio buffer "${bufferId}" already exists`),
                });
                expect(getCachedAudioBuffer({ bufferId })).toBe(cachedBefore);
                expect(JSON.stringify(readClip(clipId))).toBe(clipBefore);
            }
        );

        it('replaces an empty supplied reversed buffer id with a minted one, never caching audio under ""', async () => {
            const result = await reverseThroughBatch('verse', '');

            expect(outcomeOf(result)).toEqual({ status: 'committed' });
            expect(readClip('verse')?.audioBufferId).toMatch(/^reversed-command-/);
            expect(getCachedAudioBuffer({ bufferId: '' })).toBeNull();
        });

        it('refuses a whitespace-only supplied reversed buffer id, leaving the cache and clip unchanged', async () => {
            const clipBefore = JSON.stringify(readClip('verse'));

            const result = await reverseThroughBatch('verse', '   ');

            expect(outcomeOf(result)).toEqual({
                status: 'conflicted',
                reason: expect.stringContaining('The reversed buffer ID must not be blank'),
            });
            expect(getCachedAudioBuffer({ bufferId: '   ' })).toBeNull();
            expect(JSON.stringify(readClip('verse'))).toBe(clipBefore);
        });

        it('refuses a supplied reversed buffer id only a clip holds, though the cache has evicted it', async () => {
            expect(getCachedAudioBuffer({ bufferId: 'dangling' })).toBeNull();
            const clipBefore = JSON.stringify(readClip('verse'));

            const result = await reverseThroughBatch('verse', 'dangling');

            expect(outcomeOf(result)).toEqual({
                status: 'conflicted',
                reason: expect.stringContaining('Audio buffer "dangling" already exists'),
            });
            expect(getCachedAudioBuffer({ bufferId: 'dangling' })).toBeNull();
            expect(JSON.stringify(readClip('verse'))).toBe(clipBefore);
        });

        it('refuses a supplied reversed buffer id only the undo history names, though the cache has evicted it', async () => {
            const restore = (expected: string, restored: string): AppAction => ({
                type: 'restoreReversedClip',
                payload: { clipId: 'other', expectedAudioBufferId: expected, audioBufferId: restored, name: 'Other' },
            });
            undoHistoryStore.set({
                past: [
                    {
                        id: 'earlier-reverse',
                        label: 'Reverse clip',
                        timestamp: 0,
                        source: 'manual',
                        kind: 'action',
                        action: { type: 'reverseClip', payload: { clipId: 'other', reversedBufferId: 'history-only' } },
                        inverseAction: restore('history-only', 'foreign'),
                        redoAction: restore('foreign', 'history-only'),
                    },
                ],
                future: [],
            });
            expect(getCachedAudioBuffer({ bufferId: 'history-only' })).toBeNull();
            const clipBefore = JSON.stringify(readClip('verse'));

            const result = await reverseThroughBatch('verse', 'history-only');

            expect(outcomeOf(result)).toEqual({
                status: 'conflicted',
                reason: expect.stringContaining('Audio buffer "history-only" already exists'),
            });
            expect(getCachedAudioBuffer({ bufferId: 'history-only' })).toBeNull();
            expect(JSON.stringify(readClip('verse'))).toBe(clipBefore);
        });
    });

    describe('reverseClip through lone executeAppAction', () => {
        it.each([
            ['another clip’s cached buffer', 'foreign', 'Audio buffer "foreign" already exists'],
            ['the clip’s own cached buffer', 'loaded', 'Audio buffer "loaded" already exists'],
        ])(
            'refuses a supplied reversed buffer id naming %s, leaving the cache, clips, and undo history unchanged',
            async (_name, bufferId, reason) => {
                const cachedBefore = getCachedAudioBuffer({ bufferId });
                expect(cachedBefore).not.toBeNull();
                const samplesBefore = cachedBefore!.getChannelData(0).slice();
                const tracksBefore = JSON.stringify(trackStore.value);

                let error: unknown;
                try {
                    await executeAppAction({
                        type: 'reverseClip',
                        payload: { clipId: 'verse', reversedBufferId: bufferId },
                    });
                } catch (error_) {
                    error = error_;
                }

                expect(isAppActionConflictError(error)).toBe(true);
                expect(error).toMatchObject({
                    name: 'AppActionConflictError',
                    message: expect.stringContaining(reason),
                });

                const cachedAfter = getCachedAudioBuffer({ bufferId });
                expect(cachedAfter).toBe(cachedBefore);
                expect(cachedAfter?.getChannelData(0)).toEqual(samplesBefore);
                expect(JSON.stringify(trackStore.value)).toBe(tracksBefore);
                expect(undoHistoryStore.value?.past.length).toBe(0);
            }
        );

        it.each([
            ['an evicted buffer held by another clip', 'dangling', 'Audio buffer "dangling" already exists'],
            ['a buffer held by a locked clip', 'locked-buf', 'Audio buffer "locked-buf" already exists'],
            ['a whitespace-only reversed buffer id', '   ', 'The reversed buffer ID must not be blank'],
        ])(
            'refuses a supplied reversed buffer id naming %s, leaving the uncached slot, clips, and undo history unchanged',
            async (_name, bufferId, reason) => {
                expect(getCachedAudioBuffer({ bufferId })).toBeNull();
                const tracksBefore = JSON.stringify(trackStore.value);

                let error: unknown;
                try {
                    await executeAppAction({
                        type: 'reverseClip',
                        payload: { clipId: 'verse', reversedBufferId: bufferId },
                    });
                } catch (error_) {
                    error = error_;
                }

                expect(isAppActionConflictError(error)).toBe(true);
                expect(error).toMatchObject({
                    name: 'AppActionConflictError',
                    message: expect.stringContaining(reason),
                });

                expect(getCachedAudioBuffer({ bufferId })).toBeNull();
                expect(JSON.stringify(trackStore.value)).toBe(tracksBefore);
                expect(undoHistoryStore.value?.past.length).toBe(0);
            }
        );

        it('refuses a supplied reversed buffer id only the undo history names, leaving the cache, clips, and history unchanged', async () => {
            const restore = (expected: string, restored: string): AppAction => ({
                type: 'restoreReversedClip',
                payload: { clipId: 'other', expectedAudioBufferId: expected, audioBufferId: restored, name: 'Other' },
            });
            undoHistoryStore.set({
                past: [
                    {
                        id: 'earlier-reverse',
                        label: 'Reverse clip',
                        timestamp: 0,
                        source: 'manual',
                        kind: 'action',
                        action: { type: 'reverseClip', payload: { clipId: 'other', reversedBufferId: 'history-only' } },
                        inverseAction: restore('history-only', 'foreign'),
                        redoAction: restore('foreign', 'history-only'),
                    },
                ],
                future: [],
            });
            expect(getCachedAudioBuffer({ bufferId: 'history-only' })).toBeNull();
            const tracksBefore = JSON.stringify(trackStore.value);

            let error: unknown;
            try {
                await executeAppAction({
                    type: 'reverseClip',
                    payload: { clipId: 'verse', reversedBufferId: 'history-only' },
                });
            } catch (error_) {
                error = error_;
            }

            expect(isAppActionConflictError(error)).toBe(true);
            expect(error).toMatchObject({
                name: 'AppActionConflictError',
                message: expect.stringContaining('Audio buffer "history-only" already exists'),
            });
            expect(getCachedAudioBuffer({ bufferId: 'history-only' })).toBeNull();
            expect(JSON.stringify(trackStore.value)).toBe(tracksBefore);
            expect(undoHistoryStore.value?.past.length).toBe(1);
            expect(undoHistoryStore.value?.future.length).toBe(0);
        });

        it('mints a fresh reversed buffer id for a lone dispatch and round-trips through undo and redo', async () => {
            await executeAppAction({ type: 'reverseClip', payload: { clipId: 'verse' } });

            const reversedId = readClip('verse')?.audioBufferId;
            expect(reversedId).toMatch(/^reversed-command-/);
            expect(readClip('verse')?.name).toBe('Verse (reversed)');

            await undo();
            expect(readClip('verse')?.audioBufferId).toBe('loaded');
            expect(readClip('verse')?.name).toBe('Verse');

            await redo();
            expect(readClip('verse')?.audioBufferId).toBe(reversedId);
            expect(readClip('verse')?.name).toBe('Verse (reversed)');
        });

        it('reverses a repeated loop body per pass and round-trips exactly through undo and redo', async () => {
            const original = readClip('looped-repeat');
            const originalJson = JSON.stringify(original);

            const result = await reverseThroughBatch('looped-repeat');

            expect(outcomeOf(result)).toEqual({ status: 'committed' });
            const reversed = readClip('looped-repeat')!;
            expect(reversed.audioBufferId).toMatch(/^reversed-command-/);
            expect(reversed).toMatchObject({
                loopEnabled: true,
                loopLength: 1,
                loopOriginBeat: 0,
                audioOffsetSeconds: 9.5,
            });
            const segments = projectAudioLoopPassSegments({
                clip: reversed,
                loopLengthBeats: 1,
                iterationStartBeat: 0,
                iterationEndBeat: 4,
                stretchRatio: 1,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat * 0.5,
            });
            expect(segments.map((segment) => segment.sourceStartSeconds)).toEqual([9.5, 9.5, 9.5, 9.5]);

            await undo();
            expect(JSON.stringify(readClip('looped-repeat'))).toBe(originalJson);

            await redo();
            expect(readClip('looped-repeat')).toEqual(reversed);
        });

        it('round-trips two repeated-loop reverses through undo and redo exactly', async () => {
            const original = readClip('looped-repeat');

            const firstResult = await reverseThroughBatch('looped-repeat');
            expect(outcomeOf(firstResult)).toEqual({ status: 'committed' });
            const first = readClip('looped-repeat');
            const secondResult = await reverseThroughBatch('looped-repeat');
            expect(outcomeOf(secondResult)).toEqual({ status: 'committed' });
            const second = readClip('looped-repeat');
            expect(second).toMatchObject({ loopEnabled: true, loopLength: 1, audioOffsetSeconds: 0 });

            await undo();
            expect(readClip('looped-repeat')).toEqual(first);
            await undo();
            expect(readClip('looped-repeat')).toEqual(original);
            await redo();
            expect(readClip('looped-repeat')).toEqual(first);
            await redo();
            expect(readClip('looped-repeat')).toEqual(second);
        });

        it('replaces an empty supplied reversed buffer id with a minted one, never caching audio under ""', async () => {
            await executeAppAction({ type: 'reverseClip', payload: { clipId: 'verse', reversedBufferId: '' } });

            expect(readClip('verse')?.audioBufferId).toMatch(/^reversed-command-/);
            expect(readClip('verse')?.name).toBe('Verse (reversed)');
            expect(getCachedAudioBuffer({ bufferId: '' })).toBeNull();
        });

        it('refuses a supplied reversed buffer id held only by an inactive arrangement, leaving the cache, clips, and history unchanged', async () => {
            arrangementStore.set({
                activeArrangementId: defaultArrangementId,
                arrangements: [
                    {
                        id: defaultArrangementId,
                        name: 'Arrangement 1',
                        tracks: { tracks: [], selectedTrackId: null },
                        automation: { lanes: [] },
                        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                    },
                    {
                        id: 'arr-inactive',
                        name: 'Arrangement 2',
                        tracks: {
                            tracks: [
                                TrackDummy.create({
                                    id: 't-inactive',
                                    clips: [
                                        ClipDummy.create({
                                            id: 'ic1',
                                            trackId: 't-inactive',
                                            audioBufferId: 'inactive-shared',
                                        }),
                                    ],
                                }),
                            ],
                            selectedTrackId: null,
                        },
                        automation: { lanes: [] },
                        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                    },
                ],
            });
            expect(getCachedAudioBuffer({ bufferId: 'inactive-shared' })).toBeNull();
            const tracksBefore = JSON.stringify(trackStore.value);

            let error: unknown;
            try {
                await executeAppAction({
                    type: 'reverseClip',
                    payload: { clipId: 'verse', reversedBufferId: 'inactive-shared' },
                });
            } catch (error_) {
                error = error_;
            }

            expect(isAppActionConflictError(error)).toBe(true);
            expect(error).toMatchObject({
                name: 'AppActionConflictError',
                message: expect.stringContaining('Audio buffer "inactive-shared" already exists'),
            });
            expect(getCachedAudioBuffer({ bufferId: 'inactive-shared' })).toBeNull();
            expect(JSON.stringify(trackStore.value)).toBe(tracksBefore);
            expect(undoHistoryStore.value?.past.length).toBe(0);
        });
    });
});
