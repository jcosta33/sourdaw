import { Buffer } from 'node:buffer';

import { clone, getHeads, getObjectId } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    cacheAudioBuffer,
    clearCachedAudioBuffers,
    configureAudioDeviceRuntimeSink,
    getCachedAudioBuffer,
    getCompensationDelay,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createAutomationLane } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    getMacroHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
    redo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    recordActionHistoryEntry,
    markActionHistoryEntryReverted,
    clearActionHistory,
    mutateCrdtDoc,
    projectCrdtToStores,
    replaceCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { captureClipPitchAnalysis, restoreClipPitchAnalysis } from '#/modules/Knead/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getMidiStoreState, setMidiStoreState } from '#/modules/MIDI/useCases';
import {
    defaultProjectStoreState,
    projectStore,
    arrangementStore,
    defaultArrangementId,
} from '#/modules/Project/stores';
import { defaultTransportState, transportStore, tempoMapStore } from '#/modules/Transport/stores';
import { setNotificationEventBus, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { handleBounceSelection } from '../../../handlers/clip/handleBounceSelection';
import { handleConsolidateSelection } from '../../../handlers/clip/handleConsolidateSelection';
import { type Track } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../arrangementEventBus';
import { createTrack } from '../../createTrack';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { resolveClipsWithComping } from '../../resolveComping';
import { BOUNCE_SOURCE_CHANGED_MESSAGE } from '../bounceAuthorityConstants';
import { bounceSelection } from '../bounceSelection';
import { bounceTrack } from '../bounceTrack';
import { renderTrackOffline } from '../renderOffline';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const cache = vi.hoisted(() =>
    vi.fn((input: { buffer: AudioBuffer; bufferId?: string }) => input.bufferId ?? 'rendered-buffer')
);
vi.mock('#/modules/AudioEngine/useCases', async (original) => {
    const actual = await original<typeof import('#/modules/AudioEngine/useCases')>();
    cache.mockImplementation(actual.cacheAudioBuffer);
    return { ...actual, cacheAudioBuffer: cache };
});
vi.mock('../renderOffline', () => ({ renderTrackOffline: vi.fn() }));

registerSupportingServicePorts();
const notifications: NotifyPayload[] = [];
let publicationFault: 'none' | 'before' | 'after' | 'late-source' = 'none';
let publicationFaultCalls = 0;
let audioBufferAllocations = 0;

type RawRoot = { tracks?: { tracks: Track[] } };
function updateFixtureTrack(tracks: Track[], id: string, update: (track: Track) => Track): Track[] {
    return tracks.map((track) => {
        if (track.id === id) {
            return update(track);
        }
        return track;
    });
}
function rawTracks() {
    return structuredClone(getCrdtDoc<RawRoot>('root')?.tracks?.tracks ?? []);
}
function expectPcmEqual(actual: Float32Array, expected: Float32Array): void {
    expect(
        Buffer.compare(
            Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength),
            Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
        )
    ).toBe(0);
}
function pcmBuffer(length = 48000, sampleRate = 48000, filled = true): AudioBuffer {
    const data = new Float32Array(length);
    if (filled) {
        for (let frame = 0; frame < length; frame++) {
            data[frame] = frame / length;
        }
    }
    return {
        duration: length / sampleRate,
        sampleRate,
        length: data.length,
        numberOfChannels: 1,
        getChannelData: () => data,
        copyFromChannel: (target, _channel, offset = 0) => target.set(data.subarray(offset, offset + target.length)),
        copyToChannel: (source, _channel, offset = 0) => data.set(source, offset),
    };
}
function gateRender() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<AudioBuffer | null>();
    vi.mocked(renderTrackOffline).mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
    });
    return { entered: entered.promise, release: release.resolve };
}

beforeEach(() => {
    vi.clearAllMocks();
    fillAudioEngineToken();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    publicationFault = 'none';
    publicationFaultCalls = 0;
    audioBufferAllocations = 0;
    vi.stubGlobal('AudioBuffer', function ({ length, sampleRate }: AudioBufferOptions) {
        audioBufferAllocations++;
        return pcmBuffer(length, sampleRate, false);
    });
    notifications.length = 0;
    setNotificationEventBus({
        emit: async (event, payload) => {
            if (event === 'ui.notify' && 'message' in payload && 'level' in payload) {
                notifications.push(payload);
            }
        },
        on: () => () => undefined,
    });
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('source render admission test');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    configureAutomergeStoragePort({
        getDoc: (id) => getCrdtDoc(id),
        getDocHeads: (id) => {
            const doc = getCrdtDoc(id);
            return doc ? getHeads(doc) : undefined;
        },
        hasDoc: (id) => getCrdtDoc(id) !== undefined,
        mutateDoc: ({ docId, changeFn, beforeChange, changedKeys, message, snapshotTransaction }) => {
            if (publicationFault !== 'none') {
                publicationFaultCalls++;
                if (publicationFault === 'before') {
                    throw new Error('Controlled before-publication failure');
                }
                if (publicationFault === 'late-source') {
                    publicationFault = 'none';
                    mutateCrdtDoc<RawRoot>({
                        id: 'root',
                        changeFn: (document) => {
                            const clip = document.tracks?.tracks[0]?.clips[0];
                            if (clip) {
                                clip.audioOffsetSeconds = 4;
                            }
                        },
                    });
                }
            }
            mutateCrdtDoc({ id: docId, changeFn, beforeChange, localSlots: changedKeys, message, snapshotTransaction });
            if (publicationFault === 'after') {
                throw new Error('Controlled after-publication failure');
            }
        },
    });
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setArrangementEventBus({ emit: () => Promise.resolve() });
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        markReverted: markActionHistoryEntryReverted,
        clear: clearActionHistory,
    });
    projectStore.set(structuredClone(defaultProjectStoreState));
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
        ],
    });
    transportStore.set({ ...defaultTransportState, tempo: 60 });
    tempoMapStore.set({ changes: [] });
    automationStore.set({ lanes: [] });
    takeLaneStore.set({ lanes: [] });
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                clips: [ClipDummy.create({ id: 'source', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 })],
            },
            createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    clearCachedAudioBuffers();
    cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });
    cache.mockClear();
});
afterEach(() => {
    publicationFault = 'none';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    flushAutomergeStorageWrites();
    clearCachedAudioBuffers();
    clearHandlerRegistry();
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

describe('selection render admission through typed commands', () => {
    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'keeps a newer same-id source slip instead of publishing a stale %s',
        async (type) => {
            expect(handleBounceSelection.executionKind).toBeUndefined();
            expect(handleConsolidateSelection.executionKind).toBeUndefined();
            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            await gate.entered;
            await executeAppAction({
                type: 'slipClipContent',
                payload: { clipId: 'source', clipType: 'audio', offset: 3 },
            });
            flushAutomergeStorageWrites();
            const slipped = rawTracks();
            expect(slipped[0]?.clips[0]?.audioOffsetSeconds).toBe(3);
            const historyBefore = structuredClone(actionHistoryStore.value?.entries ?? []);
            const undoBefore = undoStore.value?.past.length;
            const rendered = pcmBuffer();
            const pcmBefore = rendered.getChannelData(0).slice();
            gate.release(rendered);
            await pending;
            flushAutomergeStorageWrites();

            expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
            expect({
                tracks: rawTracks(),
                projection: trackStore.value?.tracks,
                history: actionHistoryStore.value?.entries,
                undoCount: undoStore.value?.past.length,
                cacheCalls: cache.mock.calls.length,
                pcm: rendered.getChannelData(0),
            }).toEqual({
                tracks: slipped,
                projection: slipped,
                history: historyBefore,
                undoCount: undoBefore,
                cacheCalls: 0,
                pcm: pcmBefore,
            });
        }
    );

    it('commits unchanged source once and replays its actual callback history over the raw document', async () => {
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'peer', name: 'Peer edit' } });
        await executeAppAction({ type: 'selectTrack', payload: { trackId: 'peer' } });
        flushAutomergeStorageWrites();
        const before = rawTracks();
        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();
        const after = rawTracks();
        expect(after[0]?.clips[0]?.audioBufferId).toBe(cache.mock.calls[0]?.[0].bufferId);
        expect(after[1]?.name).toBe('Peer edit');
        expect(trackStore.value?.selectedTrackId).toBe('peer');
        expect(trackStore.value?.tracks).toEqual(after);
        expect(undoStore.value?.past).toHaveLength(2);
        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);
        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });
    it.each([
        'source-aba',
        'tempo-aba',
        'root-replacement',
        'project-identity',
        'cancel',
        'arrangement',
        'mixer',
        'buffer',
    ] as const)('refuses held sampled work after %s', async (change) => {
        const gate = gateRender();
        const controller = new AbortController();
        const pending = executeAppAction(
            { type: 'bounceSelection', payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } },
            { signal: controller.signal }
        );
        await gate.entered;
        if (change === 'source-aba') {
            await executeAppAction({
                type: 'slipClipContent',
                payload: { clipId: 'source', clipType: 'audio', offset: 3 },
            });
            await executeAppAction({
                type: 'slipClipContent',
                payload: { clipId: 'source', clipType: 'audio', offset: 1 },
            });
        } else if (change === 'tempo-aba') {
            transportStore.set({ ...transportStore.value!, tempo: 75 });
            flushAutomergeStorageWrites();
            transportStore.set({ ...transportStore.value!, tempo: 60 });
            flushAutomergeStorageWrites();
        } else if (change === 'root-replacement') {
            const doc = getCrdtDoc('root');
            if (!doc) {
                throw new Error('Expected root');
            }
            replaceCrdtDoc({ id: 'root', doc: clone(doc) });
        } else if (change === 'project-identity') {
            projectStore.set({ ...projectStore.value!, createdAt: projectStore.value!.createdAt + 1 });
            flushAutomergeStorageWrites();
        } else if (change === 'cancel') {
            controller.abort();
        } else if (change === 'arrangement') {
            arrangementStore.set({
                activeArrangementId: 'replacement-arrangement',
                arrangements: [
                    ...arrangementStore.value!.arrangements,
                    { ...arrangementStore.value!.arrangements[0]!, id: 'replacement-arrangement' },
                ],
            });
            flushAutomergeStorageWrites();
        } else if (change === 'mixer') {
            await executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: 'track-1', expectedGain: 0.8, gain: 0.4 },
            });
        } else {
            cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });
            cache.mockClear();
        }
        const expected = rawTracks();
        const undoCount = undoStore.value?.past.length;
        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(expected);
        expect(undoStore.value?.past).toHaveLength(undoCount!);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications.some((notice) => notice.message === BOUNCE_SOURCE_CHANGED_MESSAGE)).toBe(true);
    });

    it('admits an ordinary save timestamp during the held render', async () => {
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        projectStore.set({ ...projectStore.value!, updatedAt: projectStore.value!.updatedAt + 1000 });
        flushAutomergeStorageWrites();
        gate.release(pcmBuffer());
        await pending;
        expect(cache).toHaveBeenCalledTimes(1);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it.each(['before', 'late-source'] as const)(
        'publishes neither cache nor callback history after %s refusal',
        async (fault) => {
            const before = rawTracks();
            const gate = gateRender();
            const pending = executeAppAction({
                type: 'bounceSelection',
                payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
            });
            await gate.entered;
            publicationFault = fault;
            gate.release(pcmBuffer());
            await expect(pending).rejects.toThrow();
            expect(publicationFaultCalls).toBe(1);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
            const expected = structuredClone(before);
            if (fault === 'late-source') {
                expected[0]!.clips[0]!.audioOffsetSeconds = 4;
            }
            expect(rawTracks()).toEqual(expected);
            expect(trackStore.value?.tracks).toEqual(expected);
        }
    );

    it('pairs a genuinely published ambiguous result with its exact cache and callback inverse', async () => {
        const before = rawTracks();
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        publicationFault = 'after';
        const rendered = pcmBuffer();
        gate.release(rendered);
        await expect(pending).rejects.toThrow();
        publicationFault = 'none';
        expect(publicationFaultCalls).toBe(1);
        expect(cache).toHaveBeenCalledTimes(1);
        const after = rawTracks();
        const bufferId = after[0]?.clips[0]?.audioBufferId;
        expect(bufferId).toBeDefined();
        expect(getCachedAudioBuffer({ bufferId: bufferId! })).toBe(rendered);
        expect(undoStore.value?.past).toHaveLength(1);
        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);
        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });

    it('warns through the public Reverse route without publishing or clearing analysis for a wrapped loop', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                ...track,
                clips: [
                    ClipDummy.create({
                        id: 'source',
                        startBeat: 0,
                        endBeat: 5,
                        audioOffsetSeconds: 0,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                    }),
                ],
            })),
        });
        restoreClipPitchAnalysis('source', {
            contour: {
                points: [{ time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true }],
                sample_rate: 48000,
                hop_size: 256,
            },
        });
        flushAutomergeStorageWrites();
        const before = rawTracks();
        const analysis = captureClipPitchAnalysis('source');
        await executeAppAction({ type: 'reverseClip', payload: { clipId: 'source' } });
        flushAutomergeStorageWrites();
        expect(notifications).toEqual([
            { message: 'Bounce this looped clip to audio before reversing.', level: 'warning' },
        ]);
        expect(rawTracks()).toEqual(before);
        expect(captureClipPitchAnalysis('source')).toEqual(analysis);
        expect(audioBufferAllocations).toBe(0);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each([
        { canonical: false, alias: undefined },
        { canonical: false, alias: 0 },
        { canonical: false, alias: 1 },
        { canonical: true, alias: undefined },
        { canonical: true, alias: 0 },
        { canonical: true, alias: 1 },
    ])(
        'reverses and replays a lawful complete period with canonical=$canonical alias=$alias',
        async ({ canonical, alias }) => {
            const state = trackStore.value!;
            const clip = ClipDummy.create({
                id: 'source',
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: alias,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                fadeInBeats: 0.25,
                fadeOutBeats: 0.5,
            });
            if (alias === undefined) {
                delete clip.audioOffsetBeats;
            }
            if (canonical) {
                clip.audioOffsetSeconds = 1;
                clip.audioUnwrappedOffsetSeconds = 1;
                clip.audioLoopStartSeconds = 1;
                clip.audioLoopPassEntrySeconds = 1;
                clip.audioLoopPassOriginBeat = 0;
            }
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({ ...track, clips: [clip] })),
            });
            flushAutomergeStorageWrites();
            const before = rawTracks();
            const original = getCachedAudioBuffer({ bufferId: 'buffer-1' })!;
            const originalPcm = original.getChannelData(0).slice();
            await executeAppAction({
                type: 'reverseClip',
                payload: { clipId: 'source', reversedBufferId: 'lawful-reversed' },
            });
            const after = rawTracks();
            expect(after[0]?.clips[0]).toMatchObject({
                audioBufferId: 'lawful-reversed',
                fadeInBeats: 0.5,
                fadeOutBeats: 0.25,
            });
            if (canonical) {
                expect(after[0]?.clips[0]).toMatchObject({
                    audioOffsetSeconds: 3,
                    audioUnwrappedOffsetSeconds: 3,
                    audioLoopStartSeconds: 3,
                    audioLoopPassEntrySeconds: 3,
                    audioLoopPassOriginBeat: 0,
                });
            }
            const reversed = getCachedAudioBuffer({ bufferId: 'lawful-reversed' })!.getChannelData(0);
            const sourceEntry = canonical ? 1 : (alias ?? 0);
            const mirroredEntryFrame = (8 - sourceEntry - 4) * 48000;
            const originalLastFrame = (sourceEntry + 4) * 48000 - 1;
            for (let frame = 0; frame < 192000; frame++) {
                if (reversed[mirroredEntryFrame + frame] !== originalPcm[originalLastFrame - frame]) {
                    throw new Error(`Reverse PCM differs at frame ${frame}`);
                }
            }
            expectPcmEqual(original.getChannelData(0), originalPcm);
            for (let cycle = 0; cycle < 2; cycle++) {
                await undo();
                flushAutomergeStorageWrites();
                expect(rawTracks()).toEqual(before);
                await redo();
                flushAutomergeStorageWrites();
                expect(rawTracks()).toEqual(after);
            }
            expect(trackStore.value?.tracks).toEqual(after);
        }
    );

    it('undoes to both original fades and redoes to pieces without fades at the cuts', async () => {
        const state = trackStore.value!;
        const clip = ClipDummy.create({
            id: 'source',
            startBeat: 2,
            endBeat: 6,
            audioOffsetSeconds: 1,
            fadeInBeats: 0.25,
            fadeOutBeats: 0.5,
        });
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({ ...track, clips: [clip] })),
        });
        flushAutomergeStorageWrites();
        const before = rawTracks();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        await executeAppAction({ type: 'bounceSelection', payload: { trackId: 'track-1', startBeat: 3, endBeat: 5 } });
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after[0]?.clips).toMatchObject([
            { startBeat: 2, endBeat: 3, fadeInBeats: 0.25, fadeOutBeats: 0 },
            { startBeat: 5, endBeat: 6, fadeInBeats: 0, fadeOutBeats: 0.5 },
            { startBeat: 3, endBeat: 5, fadeInBeats: 0, fadeOutBeats: 0 },
        ]);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });

    it('settles already-visible owner edits before sampling rather than refusing their later flush', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                ...track,
                clips: track.clips.map((clip) => ({ ...clip, audioOffsetSeconds: 2 })),
            })),
        });
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        expect(rawTracks()[0]?.clips[0]?.audioOffsetSeconds).toBe(2);
        gate.release(pcmBuffer());
        await pending;
        expect(cache).toHaveBeenCalledTimes(1);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(notifications).toHaveLength(0);
    });

    it('refuses when a formerly unrelated peer joins the sampled routing graph', async () => {
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        await executeAppAction({
            type: 'setTrackOutput',
            payload: { trackId: 'peer', outputId: 'track-1', expectedOutputId: 'master' },
        });
        flushAutomergeStorageWrites();
        const expected = rawTracks();
        gate.release(pcmBuffer());
        await pending;
        expect(rawTracks()).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('authenticates Toaster child note sources even when their output route is outside the render subgraph', async () => {
        const state = trackStore.value!;
        const child = {
            ...createTrack({
                id: 'child',
                name: 'Pad source',
                kind: 'midi',
                parentId: 'track-1',
                withoutDefaultDevice: true,
            }),
            clips: [ClipDummy.create({ id: 'child-clip', trackId: 'child', type: 'midi' })],
        };
        trackStore.set({
            ...state,
            tracks: [
                ...updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    devices: [
                        { id: 'toaster', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                    ],
                })),
                child,
            ],
        });
        const note = { id: 'note', pitch: 60, startBeat: 0, duration: 2, velocity: 100 };
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { 'child-clip': [note] },
            ccByClipId: {},
            pitchBendByClipId: {},
            noteCoordinateFormat: 'clip-relative',
        });
        flushAutomergeStorageWrites();
        expect(rawTracks().find((track) => track.id === 'child')?.outputId).toBe('master');
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'child-clip': [{ ...note, pitch: 65 }] } });
        flushAutomergeStorageWrites();
        const expected = rawTracks();
        gate.release(pcmBuffer());
        await pending;
        expect(rawTracks()).toEqual(expected);
        expect(midiStore.value?.notesByClipId['child-clip']?.[0]?.pitch).toBe(65);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('authenticates global compensation when an unrelated peer gains a latency-producing device', async () => {
        const previousDelay = getCompensationDelay('track-1');
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                devices: [
                    {
                        id: 'latency',
                        name: 'Detector',
                        type: 'builtin-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            })),
        });
        flushAutomergeStorageWrites();
        expect(getCompensationDelay('track-1')).toBeGreaterThan(previousDelay);
        const expected = rawTracks();
        gate.release(pcmBuffer());
        await pending;
        expect(rawTracks()).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('refuses a changed baked automation lane during the render', async () => {
        const gate = gateRender();
        const pending = executeAppAction({
            type: 'bounceSelection',
            payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
        });
        await gate.entered;
        const lane = createAutomationLane('track-1', 'volume', 'Volume');
        lane.points = [{ beat: 2, value: 0.3, curve: 'linear', tension: 0 }];
        automationStore.set({ lanes: [lane] });
        flushAutomergeStorageWrites();
        expect(automationStore.value?.lanes[0]?.points[0]?.value).toBe(0.3);
        gate.release(pcmBuffer());
        await pending;
        expect(automationStore.value?.lanes[0]).toEqual(lane);
        expect(rawTracks()[0]?.clips[0]?.id).toBe('source');
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });
    it('keeps two successful same-millisecond bounces as distinct history material', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(1794000000000);
        const firstPcm = pcmBuffer();
        const secondPcm = pcmBuffer();
        secondPcm.getChannelData(0).fill(0.75);
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(firstPcm).mockResolvedValueOnce(secondPcm);
        const action = { type: 'bounceSelection' as const, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } };
        await executeAppAction(action);
        const firstId = rawTracks()[0]!.clips[0]!.audioBufferId!;
        await executeAppAction(action);
        const secondId = rawTracks()[0]!.clips[0]!.audioBufferId!;
        await undo();
        flushAutomergeStorageWrites();
        const restored = getCachedAudioBuffer({ bufferId: rawTracks()[0]!.clips[0]!.audioBufferId! })!;
        expect({
            distinct: firstId !== secondId,
            restoredPcm: [0, 10, 47999].map((frame) => restored.getChannelData(0)[frame]),
        }).toEqual({ distinct: true, restoredPcm: [0, 10, 47999].map((frame) => firstPcm.getChannelData(0)[frame]) });
        await redo();
        flushAutomergeStorageWrites();
        expectPcmEqual(getCachedAudioBuffer({ bufferId: secondId })!.getChannelData(0), secondPcm.getChannelData(0));
    });

    it('replays a recorded reverse into a fresh buffer and leaves the first reversed audio untouched', async () => {
        const state = trackStore.value!;
        const completePeriodClip = (id: string, trackId: string) => {
            const clip = ClipDummy.create({
                id,
                trackId,
                startBeat: 0,
                endBeat: 4,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
            });
            delete clip.audioOffsetBeats;
            return clip;
        };
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(
                updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    clips: [completePeriodClip('source', 'track-1')],
                })),
                'peer',
                (track) => ({ ...track, clips: [completePeriodClip('second', 'peer')] })
            ),
        });
        flushAutomergeStorageWrites();
        registerHandlerMap(getMacroHandlers());
        await executeAppAction({
            type: 'reverseClip',
            payload: { clipId: 'source', reversedBufferId: 'recorded-reversed' },
        });
        const firstReversed = getCachedAudioBuffer({ bufferId: 'recorded-reversed' })!;
        const firstReversedPcm = firstReversed.getChannelData(0).slice();
        cache.mockClear();
        macroStore.set({
            macros: [
                {
                    id: 'reverse-macro',
                    name: 'Reverse',
                    actions: [
                        { type: 'reverseClip', payload: { clipId: 'second', reversedBufferId: 'recorded-reversed' } },
                    ],
                    createdAt: 0,
                },
            ],
            recording: false,
            currentRecording: [],
        });

        await executeAppAction({ type: 'playMacro', payload: { macroId: 'reverse-macro' } });
        flushAutomergeStorageWrites();

        const clips = rawTracks().flatMap((track) => track.clips);
        const replayedBufferId = clips.find((clip) => clip.id === 'second')?.audioBufferId;
        expect(clips.find((clip) => clip.id === 'source')?.audioBufferId).toBe('recorded-reversed');
        expect(replayedBufferId).toBeDefined();
        expect(replayedBufferId).not.toBe('buffer-1');
        expect(replayedBufferId).not.toBe('recorded-reversed');
        expect(cache.mock.calls.map(([input]) => input.bufferId)).toEqual([replayedBufferId]);
        expect(getCachedAudioBuffer({ bufferId: 'recorded-reversed' })).toBe(firstReversed);
        expectPcmEqual(firstReversed.getChannelData(0), firstReversedPcm);

        await undo();
        flushAutomergeStorageWrites();
        expect(
            rawTracks()
                .flatMap((track) => track.clips)
                .find((clip) => clip.id === 'second')?.audioBufferId
        ).toBe('buffer-1');
        await redo();
        flushAutomergeStorageWrites();
        expect(
            rawTracks()
                .flatMap((track) => track.clips)
                .find((clip) => clip.id === 'second')?.audioBufferId
        ).toBe(replayedBufferId);
    });
});

type FullRawRoot = {
    tracks?: { tracks: Track[] };
    midi?: ReturnType<typeof getMidiStoreState>;
};

function rawRootMidi() {
    return structuredClone(getCrdtDoc<FullRawRoot>('root')?.midi);
}

describe('identity-scoped selection bounce/consolidate Undo/Redo (#6308)', () => {
    beforeEach(() => {
        fillCrdtDocumentRegisteredPorts();
        registerProjectSlotProjections();
        setMidiStoreState({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
    });

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'preserves independent peer and source track renames across %s Undo and Redo',
        async (type) => {
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const bouncedClip = rawTracks()[0]?.clips[0];
            expect(bouncedClip?.audioBufferId).toBeDefined();
            const bouncedBufferId = bouncedClip!.audioBufferId!;

            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0]!.name = 'Remote source rename';
                    doc.tracks!.tracks[1]!.name = 'Remote peer edit';
                },
            });
            projectCrdtToStores();

            await undo();
            flushAutomergeStorageWrites();

            expect(rawTracks()[0]?.name).toBe('Remote source rename');
            expect(rawTracks()[1]?.name).toBe('Remote peer edit');
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual(['source']);
            expect(trackStore.value?.tracks[0]?.name).toBe('Remote source rename');
            expect(trackStore.value?.tracks[1]?.name).toBe('Remote peer edit');
            expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(['source']);
            expect(getCachedAudioBuffer({ bufferId: 'buffer-1' })).toBeDefined();

            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()[0]?.name).toBe('Remote source rename');
            expect(rawTracks()[1]?.name).toBe('Remote peer edit');
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual([bouncedClip!.id]);
            expect(trackStore.value?.tracks[0]?.name).toBe('Remote source rename');
            expect(trackStore.value?.tracks[1]?.name).toBe('Remote peer edit');
            expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual([bouncedClip!.id]);
            expect(getCachedAudioBuffer({ bufferId: bouncedBufferId })).toBeDefined();
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'does not revert peer rename made via mutateCrdtDoc without projection or via renameTrack on %s Undo',
        async (type) => {
            // 1) mutateCrdtDoc WITHOUT projectCrdtToStores
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[1]!.name = 'Remote peer edit';
                },
            });

            await undo();
            flushAutomergeStorageWrites();

            expect(rawTracks()[1]?.name).toBe('Remote peer edit');
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual(['source']);

            // 2) executeAppAction renameTrack (committed during held render or non-undoable) leaves Undo restoring source while keeping peer rename
            clearUndoHistory();
            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            await gate.entered;
            await executeAppAction({ type: 'renameTrack', payload: { trackId: 'peer', name: 'Remote peer edit' } });
            flushAutomergeStorageWrites();
            gate.release(pcmBuffer());
            await pending;
            flushAutomergeStorageWrites();

            expect(trackStore.value?.tracks[1]?.name).toBe('Remote peer edit');
            expect(rawTracks()[1]?.name).toBe('Remote peer edit');

            // Also test an independent renameTrack with skipUndo after bounce completes
            await executeAppAction(
                { type: 'renameTrack', payload: { trackId: 'peer', name: 'Remote peer edit 2' } },
                { skipUndo: true }
            );
            flushAutomergeStorageWrites();

            await undo();
            flushAutomergeStorageWrites();

            expect(rawTracks()[1]?.name).toBe('Remote peer edit 2');
            expect(trackStore.value?.tracks[1]?.name).toBe('Remote peer edit 2');
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual(['source']);
            expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(['source']);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'preserves unrelated clips, tracks, and MIDI across %s Undo and Redo while restoring exact order',
        async (type) => {
            const outsideBefore = ClipDummy.create({
                id: 'outside-before',
                startBeat: 0,
                endBeat: 1,
                audioOffsetSeconds: 0,
            });
            const sourceSpan = ClipDummy.create({
                id: 'source-span',
                type: 'midi',
                startBeat: 1,
                endBeat: 8,
            });
            const outsideAfter = ClipDummy.create({
                id: 'outside-after',
                startBeat: 9,
                endBeat: 10,
                audioOffsetSeconds: 0,
            });
            const unrelatedMidiClip = ClipDummy.create({
                id: 'unrelated-midi',
                type: 'midi',
                startBeat: 12,
                endBeat: 16,
            });

            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [outsideBefore, sourceSpan, outsideAfter, unrelatedMidiClip],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const initialSourceNotes = [
                { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                { id: 'n-mid', pitch: 62, startBeat: 2.5, duration: 0.5, velocity: 100 },
                { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
            ];
            const initialSourceCc = [{ id: 'cc-src', controller: 1, value: 64, beat: 0.5, channel: 0 }];
            const initialSourcePb = [{ id: 'pb-src', value: 128, beat: 0.5, channel: 0 }];
            setMidiStoreState({
                notesByClipId: {
                    'source-span': structuredClone(initialSourceNotes),
                    'unrelated-midi': [{ id: 'n-unrel-1', pitch: 72, startBeat: 0, duration: 1, velocity: 90 }],
                },
                ccByClipId: {
                    'source-span': structuredClone(initialSourceCc),
                    'unrelated-midi': [{ id: 'cc-unrel-1', controller: 7, value: 80, beat: 0, channel: 0 }],
                },
                pitchBendByClipId: {
                    'source-span': structuredClone(initialSourcePb),
                    'unrelated-midi': [{ id: 'pb-unrel-1', value: -200, beat: 0, channel: 0 }],
                },
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const postBounceTrack1Clips = structuredClone(rawTracks()[0]!.clips);
            const postBounceOrder = postBounceTrack1Clips.map((c) => c.id);
            const postBounceRightClip = postBounceTrack1Clips.find(
                (c) => c.id.startsWith('clip-bsel-') && c.startBeat === 6
            );
            expect(postBounceRightClip).toBeDefined();
            const postBounceRightNotes = structuredClone(getMidiStoreState()?.notesByClipId[postBounceRightClip!.id]);
            const postBounceSourceNotes = structuredClone(getMidiStoreState()?.notesByClipId['source-span']);

            // Independent post-bounce edits: add peer-2, add later-clip, edit outsideBefore, edit unrelatedMidiClip
            const peer2 = createTrack({ id: 'peer-2', name: 'Peer 2', kind: 'audio' });
            const laterClip = ClipDummy.create({ id: 'later-clip', startBeat: 20, endBeat: 22 });
            const editedUnrelatedNotes = [
                { id: 'n-unrel-1', pitch: 72, startBeat: 0, duration: 1, velocity: 90 },
                { id: 'n-unrel-2', pitch: 76, startBeat: 1, duration: 0.5, velocity: 110 },
            ];
            const editedUnrelatedCc = [{ id: 'cc-unrel-1', controller: 7, value: 120, beat: 0.5, channel: 0 }];
            const editedUnrelatedPb = [{ id: 'pb-unrel-1', value: 512, beat: 0.5, channel: 0 }];

            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks.push(peer2);
                    const t1 = doc.tracks!.tracks[0]!;
                    t1.clips[0]!.color = 'peer-blue';
                    t1.clips.push(laterClip);
                    doc.midi!.notesByClipId['unrelated-midi'] = structuredClone(editedUnrelatedNotes);
                    doc.midi!.ccByClipId['unrelated-midi'] = structuredClone(editedUnrelatedCc);
                    doc.midi!.pitchBendByClipId['unrelated-midi'] = structuredClone(editedUnrelatedPb);
                },
            });
            projectCrdtToStores();

            await undo();
            flushAutomergeStorageWrites();

            expect(rawTracks().map((t) => t.id)).toEqual(['track-1', 'peer', 'peer-2']);
            expect(trackStore.value?.tracks.map((t) => t.id)).toEqual(['track-1', 'peer', 'peer-2']);
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual([
                'outside-before',
                'source-span',
                'outside-after',
                'unrelated-midi',
                'later-clip',
            ]);
            expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual([
                'outside-before',
                'source-span',
                'outside-after',
                'unrelated-midi',
                'later-clip',
            ]);
            expect(rawTracks()[0]?.clips[0]?.color).toBe('peer-blue');
            expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe('peer-blue');
            expect(rawTracks()[0]?.clips[1]).toEqual(sourceSpan);
            expect(getMidiStoreState()?.notesByClipId['source-span']).toEqual(initialSourceNotes);
            expect(getMidiStoreState()?.ccByClipId['source-span']).toEqual(initialSourceCc);
            expect(getMidiStoreState()?.pitchBendByClipId['source-span']).toEqual(initialSourcePb);
            expect(rawRootMidi()?.notesByClipId['source-span']).toEqual(initialSourceNotes);
            expect(getMidiStoreState()?.notesByClipId[postBounceRightClip!.id]).toBeUndefined();
            expect(getMidiStoreState()?.notesByClipId['unrelated-midi']).toEqual(editedUnrelatedNotes);
            expect(getMidiStoreState()?.ccByClipId['unrelated-midi']).toEqual(editedUnrelatedCc);
            expect(getMidiStoreState()?.pitchBendByClipId['unrelated-midi']).toEqual(editedUnrelatedPb);
            expect(rawRootMidi()?.notesByClipId['unrelated-midi']).toEqual(editedUnrelatedNotes);

            // Add another unrelated clip after Undo before Redo
            const afterUndoClip = ClipDummy.create({ id: 'after-undo-clip', startBeat: 24, endBeat: 26 });
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0]!.clips.push(afterUndoClip);
                },
            });
            projectCrdtToStores();

            await redo();
            flushAutomergeStorageWrites();

            const expectedRedoOrder = [...postBounceOrder, 'later-clip', 'after-undo-clip'];
            expect(rawTracks().map((t) => t.id)).toEqual(['track-1', 'peer', 'peer-2']);
            expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual(expectedRedoOrder);
            expect(trackStore.value?.tracks[0]?.clips.map((c) => c.id)).toEqual(expectedRedoOrder);
            expect(rawTracks()[0]?.clips[0]?.color).toBe('peer-blue');
            expect(trackStore.value?.tracks[0]?.clips[0]?.color).toBe('peer-blue');
            expect(getMidiStoreState()?.notesByClipId['source-span']).toEqual(postBounceSourceNotes);
            expect(getMidiStoreState()?.notesByClipId[postBounceRightClip!.id]).toEqual(postBounceRightNotes);
            expect(getMidiStoreState()?.notesByClipId['unrelated-midi']).toEqual(editedUnrelatedNotes);
            expect(getMidiStoreState()?.ccByClipId['unrelated-midi']).toEqual(editedUnrelatedCc);
            expect(getMidiStoreState()?.pitchBendByClipId['unrelated-midi']).toEqual(editedUnrelatedPb);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Undo on same-ID clip replacement, same-ID track replacement, and ID reuse collision',
        async (type) => {
            // 1) Same-ID replacement of bounced clip
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const bouncedCopy = structuredClone(rawTracks()[0]!.clips[0]!);
            const originalBouncedObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0]!.clips[0] = bouncedCopy;
                },
            });
            const replacedClipObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            expect(replacedClipObjectId).not.toBe(originalBouncedObjectId);
            const expectedTracks1 = rawTracks();
            const expectedStore1 = structuredClone(trackStore.value?.tracks);
            const expectedMidi1 = structuredClone(midiStore.value);
            const pastBefore1 = undoStore.value?.past.slice() ?? [];

            const undoResult1 = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult1).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracks1);
            expect(trackStore.value?.tracks).toEqual(expectedStore1);
            expect(midiStore.value).toEqual(expectedMidi1);
            expect(getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!)).toBe(
                replacedClipObjectId
            );
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 2) Same-ID replacement of target track
            notifications.length = 0;
            clearUndoHistory();
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [ClipDummy.create({ id: 'source', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 })],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const trackCopy = structuredClone(rawTracks()[0]!);
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0] = trackCopy;
                },
            });
            const expectedTracks2 = rawTracks();
            const pastBefore2 = undoStore.value?.past.slice() ?? [];
            const undoResult2 = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult2).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore2);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracks2);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 3) ID reuse collision before Undo (peer holds 'source' clip ID)
            notifications.length = 0;
            clearUndoHistory();
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [ClipDummy.create({ id: 'source', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 })],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[1]!.clips.push(
                        ClipDummy.create({ id: 'source', trackId: 'peer', startBeat: 0, endBeat: 2 })
                    );
                },
            });
            projectCrdtToStores();
            const expectedTracks3 = rawTracks();
            const pastBefore3 = undoStore.value?.past.slice() ?? [];
            const undoResult3 = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult3).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore3);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracks3);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Redo on same-ID replacement of restored source clip and drops the future entry',
        async (type) => {
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            await undo();
            flushAutomergeStorageWrites();

            const restoredSource = structuredClone(rawTracks()[0]!.clips[0]!);
            const originalSourceObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0]!.clips[0] = restoredSource;
                },
            });
            const replacedSourceObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            expect(replacedSourceObjectId).not.toBe(originalSourceObjectId);
            const expectedTracks = rawTracks();
            const expectedStore = structuredClone(trackStore.value?.tracks);

            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedTracks);
            expect(trackStore.value?.tracks).toEqual(expectedStore);
            expect(getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!)).toBe(
                replacedSourceObjectId
            );
            expect(undoStore.value?.future).toHaveLength(0);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Undo and Redo after root document replacement',
        async (type) => {
            // 1) Root replacement before Undo
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const docBeforeUndo = getCrdtDoc('root');
            if (!docBeforeUndo) {
                throw new Error('Expected root');
            }
            const expectedTracksUndo = rawTracks();
            const expectedStoreUndo = structuredClone(trackStore.value?.tracks);
            const pastBeforeUndo = undoStore.value?.past.slice() ?? [];
            replaceCrdtDoc({ id: 'root', doc: clone(docBeforeUndo) });

            const undoResult = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBeforeUndo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracksUndo);
            expect(trackStore.value?.tracks).toEqual(expectedStoreUndo);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 2) Root replacement after Undo before Redo
            notifications.length = 0;
            clearUndoHistory();
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [ClipDummy.create({ id: 'source', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 })],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();
            await undo();
            flushAutomergeStorageWrites();

            const docBeforeRedo = getCrdtDoc('root');
            if (!docBeforeRedo) {
                throw new Error('Expected root');
            }
            const expectedTracksRedo = rawTracks();
            const expectedStoreRedo = structuredClone(trackStore.value?.tracks);
            replaceCrdtDoc({ id: 'root', doc: clone(docBeforeRedo) });

            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedTracksRedo);
            expect(trackStore.value?.tracks).toEqual(expectedStoreRedo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'restores exact mixed audio/MIDI fragments, CC, pitch-bend, and buffers across repeated %s Undo/Redo cycles',
        async (type) => {
            const audioSpan = ClipDummy.create({
                id: 'audio-span',
                type: 'audio',
                startBeat: 0,
                endBeat: 10,
                audioOffsetSeconds: 0,
                audioBufferId: 'buffer-1',
            });
            const midiCrossing = ClipDummy.create({
                id: 'midi-cross',
                type: 'midi',
                startBeat: 4,
                endBeat: 9,
            });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Mixed', kind: 'audio' }),
                        clips: [audioSpan, midiCrossing],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const notes = [
                { id: 'n-1', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 },
                { id: 'n-2', pitch: 64, startBeat: 3, duration: 0.5, velocity: 100 },
            ];
            const cc = [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }];
            const pb = [{ id: 'pb-1', value: 256, beat: 0.5, channel: 0 }];
            setMidiStoreState({
                notesByClipId: { 'midi-cross': structuredClone(notes) },
                ccByClipId: { 'midi-cross': structuredClone(cc) },
                pitchBendByClipId: { 'midi-cross': structuredClone(pb) },
            });
            flushAutomergeStorageWrites();

            const beforeTracks = rawTracks();
            const beforeMidi = structuredClone(getMidiStoreState());

            const rendered = pcmBuffer();
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(rendered);
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            const afterMidi = structuredClone(getMidiStoreState());
            const bouncedBufferId = afterTracks[0]!.clips.find((c) => c.id.startsWith('bounced-sel-'))!.audioBufferId!;
            expect(getCachedAudioBuffer({ bufferId: bouncedBufferId })).toBe(rendered);

            for (let cycle = 0; cycle < 2; cycle++) {
                await undo();
                flushAutomergeStorageWrites();
                expect(rawTracks()).toEqual(beforeTracks);
                expect(trackStore.value?.tracks).toEqual(beforeTracks);
                expect(getMidiStoreState()).toEqual(beforeMidi);
                expect(getCachedAudioBuffer({ bufferId: 'buffer-1' })).toBeDefined();

                await redo();
                flushAutomergeStorageWrites();
                expect(rawTracks()).toEqual(afterTracks);
                expect(trackStore.value?.tracks).toEqual(afterTracks);
                expect(getMidiStoreState()).toEqual(afterMidi);
                expect(getCachedAudioBuffer({ bufferId: bouncedBufferId })).toBe(rendered);
            }
        }
    );

    it('commits direct bounceSelection without deferUndoEntry and replays Undo/Redo without manual flush', async () => {
        const sourceSpan = ClipDummy.create({ id: 'source-span', type: 'midi', startBeat: 1, endBeat: 8 });
        const insideMidi = ClipDummy.create({ id: 'inside-midi', type: 'midi', startBeat: 3, endBeat: 5 });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                    clips: [sourceSpan, insideMidi],
                },
                createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
            ],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
        setMidiStoreState({
            notesByClipId: {
                'source-span': [
                    { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                    { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                ],
                'inside-midi': [{ id: 'n-in', pitch: 67, startBeat: 0.25, duration: 0.5, velocity: 100 }],
            },
            ccByClipId: { 'source-span': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }] },
            pitchBendByClipId: { 'source-span': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }] },
        });
        flushAutomergeStorageWrites();

        const beforeTracks = rawTracks();
        const beforeMidi = rawRootMidi();

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        expect(await bounceSelection('track-1', 2, 6)).toBe(true);

        const afterTracks = rawTracks();
        const afterMidi = rawRootMidi();
        expect(afterTracks[0]?.clips.some((clip) => clip.id.startsWith('bounced-sel-'))).toBe(true);
        expect(afterMidi?.notesByClipId['inside-midi']).toBeUndefined();

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(rawTracks()).toEqual(beforeTracks);
        expect(rawRootMidi()).toEqual(beforeMidi);
        expect(trackStore.value?.tracks).toEqual(beforeTracks);
        expect(getMidiStoreState()).toEqual(beforeMidi);

        await redo();
        expect(rawTracks()).toEqual(afterTracks);
        expect(rawRootMidi()).toEqual(afterMidi);
        expect(trackStore.value?.tracks).toEqual(afterTracks);
        expect(getMidiStoreState()).toEqual(afterMidi);
    });

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Undo on owned/generated MIDI divergence and Redo on generated MIDI resurrection',
        async (type) => {
            const sourceSpan = ClipDummy.create({ id: 'source-span', type: 'midi', startBeat: 1, endBeat: 8 });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [sourceSpan],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            setMidiStoreState({
                notesByClipId: {
                    'source-span': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: { 'source-span': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }] },
                pitchBendByClipId: { 'source-span': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }] },
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const rightClipId = rawTracks()[0]!.clips.find((clip) => clip.id.startsWith('clip-bsel-'))!.id;
            const postBounceMidi = structuredClone(getMidiStoreState()!);

            // 1) Mutate generated MIDI clip notes before Undo
            setMidiStoreState({
                ...postBounceMidi,
                notesByClipId: {
                    ...postBounceMidi.notesByClipId,
                    [rightClipId]: [{ id: 'n-gen-edited', pitch: 76, startBeat: 0, duration: 0.5, velocity: 100 }],
                },
            });
            flushAutomergeStorageWrites();
            const pastBefore1 = undoStore.value?.past.slice() ?? [];
            const expectedTracks1 = rawTracks();
            const expectedMidi1 = rawRootMidi();

            const undoResult1 = await undo();
            flushAutomergeStorageWrites();
            expect(undoResult1).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracks1);
            expect(rawRootMidi()).toEqual(expectedMidi1);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 2) Mutate owned MIDI clip CC and pitch-bend before Undo
            notifications.length = 0;
            setMidiStoreState({
                ...postBounceMidi,
                ccByClipId: {
                    ...postBounceMidi.ccByClipId,
                    'source-span': [{ id: 'cc-edited', controller: 7, value: 120, beat: 0.5, channel: 0 }],
                },
            });
            flushAutomergeStorageWrites();
            const undoResult2 = await undo();
            flushAutomergeStorageWrites();
            expect(undoResult2).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore1);
            expect(undoStore.value?.future).toHaveLength(0);

            notifications.length = 0;
            setMidiStoreState({
                ...postBounceMidi,
                pitchBendByClipId: {
                    ...postBounceMidi.pitchBendByClipId,
                    'source-span': [{ id: 'pb-edited', value: 512, beat: 0.5, channel: 0 }],
                },
            });
            flushAutomergeStorageWrites();
            const undoResult3 = await undo();
            flushAutomergeStorageWrites();
            expect(undoResult3).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore1);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 3) Clean Undo, then resurrect generated MIDI clip data before Redo (absentMidiClipIds)
            notifications.length = 0;
            setMidiStoreState(structuredClone(postBounceMidi));
            flushAutomergeStorageWrites();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();

            const preBounceMidi = structuredClone(getMidiStoreState()!);
            setMidiStoreState({
                ...preBounceMidi,
                notesByClipId: {
                    ...preBounceMidi.notesByClipId,
                    [rightClipId]: [{ id: 'n-resurrected', pitch: 70, startBeat: 0, duration: 0.5, velocity: 100 }],
                },
            });
            flushAutomergeStorageWrites();
            const expectedTracksRedo = rawTracks();
            const expectedMidiRedo = rawRootMidi();

            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedTracksRedo);
            expect(rawRootMidi()).toEqual(expectedMidiRedo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Redo on raw-only generated MIDI resurrection without store projection',
        async (type) => {
            const sourceSpan = ClipDummy.create({ id: 'source-span', type: 'midi', startBeat: 1, endBeat: 8 });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [sourceSpan],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            setMidiStoreState({
                notesByClipId: {
                    'source-span': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: { 'source-span': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }] },
                pitchBendByClipId: { 'source-span': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }] },
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const rightClipId = rawTracks()[0]!.clips.find((clip) => clip.id.startsWith('clip-bsel-'))!.id;

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();

            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.midi!.notesByClipId[rightClipId] = [
                        { id: 'n-raw-resurrected', pitch: 70, startBeat: 0, duration: 0.5, velocity: 100 },
                    ];
                },
            });
            expect(getMidiStoreState()?.notesByClipId[rightClipId]).toBeUndefined();

            const expectedTracksRedo = rawTracks();
            const expectedMidiRedo = rawRootMidi();
            const pastBeforeRedo = undoStore.value?.past.slice() ?? [];
            notifications.length = 0;

            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedTracksRedo);
            expect(rawRootMidi()).toEqual(expectedMidiRedo);
            expect(undoStore.value?.past).toEqual(pastBeforeRedo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['notesByClipId', 'ccByClipId', 'pitchBendByClipId'] as const)(
        'refuses Undo and Redo on same-value raw %s replacement under a new Automerge objectId',
        async (slot) => {
            const sourceSpan = ClipDummy.create({ id: 'source-span', type: 'midi', startBeat: 1, endBeat: 8 });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [sourceSpan],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            setMidiStoreState({
                notesByClipId: {
                    'source-span': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: { 'source-span': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }] },
                pitchBendByClipId: { 'source-span': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }] },
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'bounceSelection',
                payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
            });
            flushAutomergeStorageWrites();

            // 1) Replace raw MIDI array with structuredClone under a new objectId before Undo
            const originalUndoArrayObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!);
            const undoArrayCopy = structuredClone(rawRootMidi()![slot]['source-span']!);
            const storeMidiBeforeUndoReplace = structuredClone(getMidiStoreState());
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.midi![slot]['source-span'] = undoArrayCopy;
                },
            });
            const replacedUndoArrayObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!);
            expect(replacedUndoArrayObjectId).not.toBe(originalUndoArrayObjectId);
            expect(getMidiStoreState()).toEqual(storeMidiBeforeUndoReplace);

            const pastBeforeUndo = undoStore.value?.past.slice() ?? [];
            const expectedTracksUndo = rawTracks();
            const undoResult = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBeforeUndo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(rawTracks()).toEqual(expectedTracksUndo);
            expect(getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!)).toBe(
                replacedUndoArrayObjectId
            );
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);

            // 2) Fresh bounce + clean Undo, then replace source MIDI array under a new objectId before Redo
            notifications.length = 0;
            clearUndoHistory();
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [sourceSpan],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            setMidiStoreState({
                notesByClipId: {
                    'source-span': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: { 'source-span': [{ id: 'cc-1', controller: 1, value: 64, beat: 0.5, channel: 0 }] },
                pitchBendByClipId: { 'source-span': [{ id: 'pb-1', value: 128, beat: 0.5, channel: 0 }] },
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'bounceSelection',
                payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
            });
            flushAutomergeStorageWrites();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();

            const originalRedoArrayObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!);
            const redoArrayCopy = structuredClone(rawRootMidi()![slot]['source-span']!);
            const storeMidiBeforeRedoReplace = structuredClone(getMidiStoreState());
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.midi![slot]['source-span'] = redoArrayCopy;
                },
            });
            const replacedRedoArrayObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!);
            expect(replacedRedoArrayObjectId).not.toBe(originalRedoArrayObjectId);
            expect(getMidiStoreState()).toEqual(storeMidiBeforeRedoReplace);

            const expectedTracksRedo = rawTracks();
            await redo();
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedTracksRedo);
            expect(undoStore.value?.future).toHaveLength(0);
            expect(getObjectId(getCrdtDoc<FullRawRoot>('root')!.midi![slot]['source-span']!)).toBe(
                replacedRedoArrayObjectId
            );
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'refuses %s Undo and Redo while a foreign root storage transaction holds pending writes',
        async (type) => {
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            let foreign: ReturnType<typeof runWithAutomergeStorageTransaction> | undefined;
            try {
                foreign = runWithAutomergeStorageTransaction(undefined, () => {
                    trackStore.set({
                        ...trackStore.value!,
                        tracks: updateFixtureTrack(trackStore.value!.tracks, 'peer', (track) => ({
                            ...track,
                            name: 'Uncommitted peer edit',
                        })),
                    });
                });

                const pastBeforeUndo = undoStore.value?.past.slice() ?? [];
                const rawBeforeUndo = rawTracks();
                const storeBeforeUndo = structuredClone(trackStore.value?.tracks);

                const undoResult = await undo();
                expect(undoResult).toEqual({ headConsumed: false });
                expect(undoStore.value?.past).toEqual(pastBeforeUndo);
                expect(undoStore.value?.future).toHaveLength(0);
                expect(rawTracks()).toEqual(rawBeforeUndo);
                expect(trackStore.value?.tracks).toEqual(storeBeforeUndo);
                expect(
                    notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
                ).toBe(true);

                foreign.abort();
                foreign = undefined;
                projectCrdtToStores();

                notifications.length = 0;
                await expect(undo()).resolves.toEqual({ headConsumed: true });
                flushAutomergeStorageWrites();
                expect(rawTracks()[0]?.clips.map((c) => c.id)).toEqual(['source']);

                foreign = runWithAutomergeStorageTransaction(undefined, () => {
                    trackStore.set({
                        ...trackStore.value!,
                        tracks: updateFixtureTrack(trackStore.value!.tracks, 'peer', (track) => ({
                            ...track,
                            name: 'Uncommitted peer edit 2',
                        })),
                    });
                });

                const rawBeforeRedo = rawTracks();
                const storeBeforeRedo = structuredClone(trackStore.value?.tracks);
                await redo();

                expect(rawTracks()).toEqual(rawBeforeRedo);
                expect(trackStore.value?.tracks).toEqual(storeBeforeRedo);
                expect(undoStore.value?.future).toHaveLength(0);
                expect(
                    notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
                ).toBe(true);
            } finally {
                foreign?.abort();
            }
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'replays overlapping %s Bounce1 -> Bounce2 -> Undo -> Undo -> Redo -> Redo cleanly',
        async (type) => {
            const initialTracks = rawTracks();
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();
            const afterBounce1 = rawTracks();
            const bounced1Id = afterBounce1[0]!.clips[0]!.id;

            const secondPcm = pcmBuffer();
            secondPcm.getChannelData(0).fill(0.5);
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(secondPcm);
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();
            const afterBounce2 = rawTracks();
            expect(afterBounce2[0]!.clips[0]!.id).not.toBe(bounced1Id);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounce1);
            expect(trackStore.value?.tracks).toEqual(afterBounce1);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(initialTracks);
            expect(trackStore.value?.tracks).toEqual(initialTracks);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounce1);
            expect(trackStore.value?.tracks).toEqual(afterBounce1);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounce2);
            expect(trackStore.value?.tracks).toEqual(afterBounce2);
            expect(undoStore.value?.past).toHaveLength(2);
            expect(undoStore.value?.future).toHaveLength(0);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'replays %s -> removeClip(bouncedClip) -> Undo -> Undo cleanly',
        async (type) => {
            const initialTracks = rawTracks();
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const afterBounce = rawTracks();
            const bouncedClipId = afterBounce[0]!.clips[0]!.id;

            await executeAppAction({ type: 'removeClip', payload: { clipId: bouncedClipId } });
            flushAutomergeStorageWrites();
            expect(rawTracks()[0]!.clips).toHaveLength(0);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounce);
            expect(trackStore.value?.tracks).toEqual(afterBounce);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(initialTracks);
            expect(trackStore.value?.tracks).toEqual(initialTracks);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(undoStore.value?.future).toHaveLength(2);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'replays spanning MIDI %s -> removeClip(rightClip) -> Undo -> Undo and restores MIDI clip data',
        async (type) => {
            const sourceSpan = ClipDummy.create({ id: 'source-span', type: 'midi', startBeat: 1, endBeat: 8 });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'midi' }),
                        clips: [sourceSpan],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            setMidiStoreState({
                notesByClipId: {
                    'source-span': [
                        { id: 'n-left', pitch: 60, startBeat: 0.25, duration: 0.5, velocity: 100 },
                        { id: 'n-right', pitch: 64, startBeat: 5.5, duration: 0.5, velocity: 100 },
                    ],
                },
                ccByClipId: {
                    'source-span': [
                        { id: 'cc-left', controller: 1, value: 64, beat: 0.5, channel: 0 },
                        { id: 'cc-right', controller: 1, value: 96, beat: 5.5, channel: 0 },
                    ],
                },
                pitchBendByClipId: {
                    'source-span': [
                        { id: 'pb-left', value: 128, beat: 0.5, channel: 0 },
                        { id: 'pb-right', value: 256, beat: 5.5, channel: 0 },
                    ],
                },
            });
            flushAutomergeStorageWrites();

            const beforeTracks = rawTracks();
            const beforeMidi = rawRootMidi();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const afterBounceTracks = rawTracks();
            const afterBounceMidi = rawRootMidi();
            const rightClipId = afterBounceTracks[0]!.clips.find((clip) => clip.id.startsWith('clip-bsel-'))!.id;
            expect(afterBounceMidi?.notesByClipId[rightClipId]).toHaveLength(1);
            expect(afterBounceMidi?.ccByClipId[rightClipId]?.length).toBeGreaterThanOrEqual(1);
            expect(afterBounceMidi?.pitchBendByClipId[rightClipId]?.length).toBeGreaterThanOrEqual(1);

            await executeAppAction({ type: 'removeClip', payload: { clipId: rightClipId } });
            flushAutomergeStorageWrites();
            expect(rawTracks()[0]!.clips.some((clip) => clip.id === rightClipId)).toBe(false);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounceTracks);
            expect(rawRootMidi()).toEqual(afterBounceMidi);
            expect(trackStore.value?.tracks).toEqual(afterBounceTracks);
            expect(getMidiStoreState()).toEqual(afterBounceMidi);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(rawRootMidi()).toEqual(beforeMidi);
            expect(trackStore.value?.tracks).toEqual(beforeTracks);
            expect(getMidiStoreState()).toEqual(beforeMidi);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterBounceTracks);
            expect(rawRootMidi()).toEqual(afterBounceMidi);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'still refuses %s Undo on peer same-ID replacement even after an unrelated removeClip -> Undo',
        async (type) => {
            const unrelated = ClipDummy.create({
                id: 'unrelated',
                trackId: 'peer',
                startBeat: 10,
                endBeat: 12,
                audioOffsetSeconds: 0,
            });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [ClipDummy.create({ id: 'source', startBeat: 2, endBeat: 6, audioOffsetSeconds: 1 })],
                    },
                    {
                        ...createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                        clips: [unrelated],
                    },
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            flushAutomergeStorageWrites();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();

            const bouncedCopy = structuredClone(rawTracks()[0]!.clips[0]!);
            const originalBouncedObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            mutateCrdtDoc<FullRawRoot>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks!.tracks[0]!.clips[0] = bouncedCopy;
                },
            });
            const replacedObjectId = getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!);
            expect(replacedObjectId).not.toBe(originalBouncedObjectId);

            await executeAppAction({ type: 'removeClip', payload: { clipId: 'unrelated' } });
            flushAutomergeStorageWrites();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();

            const pastBefore = undoStore.value?.past.slice() ?? [];
            const expectedTracks = rawTracks();
            const expectedStore = structuredClone(trackStore.value?.tracks);

            const undoResult = await undo();
            flushAutomergeStorageWrites();

            expect(undoResult).toEqual({ headConsumed: false });
            expect(undoStore.value?.past).toEqual(pastBefore);
            expect(undoStore.value?.future).toHaveLength(1);
            expect(rawTracks()).toEqual(expectedTracks);
            expect(trackStore.value?.tracks).toEqual(expectedStore);
            expect(getObjectId(getCrdtDoc<FullRawRoot>('root')!.tracks!.tracks[0]!.clips[0]!)).toBe(replacedObjectId);
            expect(
                notifications.some((n) => n.level === 'warning' && n.message.includes('project state has changed'))
            ).toBe(true);
        }
    );

    it.each(['bounceSelection', 'consolidateSelection'] as const)(
        'replays %s -> bounceTrack(replace) -> Undo -> Undo -> Redo -> Redo with synchronous callback transaction commit',
        async (type) => {
            const initialTracks = rawTracks();
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({ type, payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 } });
            flushAutomergeStorageWrites();
            const afterSelectionBounce = rawTracks();

            const secondPcm = pcmBuffer();
            secondPcm.getChannelData(0).fill(0.25);
            vi.mocked(renderTrackOffline).mockResolvedValueOnce(secondPcm);
            expect(
                await bounceTrack('track-1', {
                    includeInserts: false,
                    includeSends: false,
                    includeAutomation: false,
                    normalization: 'off',
                    tailHandling: 'off',
                    destination: 'replace',
                })
            ).toBe(true);
            flushAutomergeStorageWrites();
            const afterTrackBounce = rawTracks();
            expect(afterTrackBounce[0]!.clips[0]!.id).not.toBe(afterSelectionBounce[0]!.clips[0]!.id);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterSelectionBounce);
            expect(trackStore.value?.tracks).toEqual(afterSelectionBounce);

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(initialTracks);
            expect(trackStore.value?.tracks).toEqual(initialTracks);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterSelectionBounce);
            expect(trackStore.value?.tracks).toEqual(afterSelectionBounce);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTrackBounce);
            expect(trackStore.value?.tracks).toEqual(afterTrackBounce);
            expect(undoStore.value?.past).toHaveLength(2);
            expect(undoStore.value?.future).toHaveLength(0);
        }
    );

    describe('comped takes on consolidateSelection (#9042)', () => {
        function rawTakeLanes() {
            return structuredClone(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes ?? []);
        }

        function seedTwoTakeCompTrack() {
            const sourceClip = ClipDummy.create({
                id: 'source',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 8,
                audioOffsetBeats: 0,
                audioOffsetSeconds: 0,
            });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [sourceClip],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const seededLanes = [
                {
                    id: 'lane-track-1',
                    trackId: 'track-1',
                    takes: [
                        {
                            id: 'take-1',
                            clipId: 'source',
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 8,
                            selected: false,
                            sourceOffsetBeats: 1,
                        },
                        {
                            id: 'take-2',
                            clipId: 'source',
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                            sourceOffsetBeats: 9,
                        },
                    ],
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'take-1' },
                        { startBeat: 4, endBeat: 8, takeId: 'take-2' },
                    ],
                },
            ];
            takeLaneStore.set({ lanes: seededLanes });
            flushAutomergeStorageWrites();

            const beforeTracks = rawTracks();
            const beforeResolved = resolveClipsWithComping('track-1', beforeTracks[0]!.clips);
            expect(
                beforeResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioOffsetBeats: clip.audioOffsetBeats,
                }))
            ).toEqual([
                { id: 'source', startBeat: 0, endBeat: 4, audioOffsetBeats: 1 },
                { id: 'source', startBeat: 4, endBeat: 8, audioOffsetBeats: 13 },
            ]);

            return { seededLanes, beforeTracks, beforeResolved };
        }

        it('retires comped takes on full consolidateSelection and restores/re-retires via Undo/Redo', async () => {
            const { seededLanes, beforeTracks, beforeResolved } = seedTwoTakeCompTrack();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'consolidateSelection',
                payload: { trackId: 'track-1', startBeat: 0, endBeat: 8 },
            });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            expect(afterTracks[0]?.clips).toHaveLength(1);
            const bouncedClip = afterTracks[0]!.clips[0]!;
            expect(bouncedClip.id).not.toBe('source');

            const afterResolved = resolveClipsWithComping('track-1', afterTracks[0]!.clips);
            expect(
                afterResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioBufferId: clip.audioBufferId,
                }))
            ).toEqual([
                {
                    id: bouncedClip.id,
                    startBeat: 0,
                    endBeat: 8,
                    audioBufferId: bouncedClip.audioBufferId,
                },
            ]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(rawTakeLanes()).toEqual([]);

            await undo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
            expect(rawTakeLanes()).toEqual(seededLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(beforeResolved);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTracks);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(rawTakeLanes()).toEqual([]);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(afterResolved);
        });

        it('keeps outside takes audible on partial middle consolidateSelection and replays Undo/Redo symmetrically', async () => {
            const { seededLanes, beforeTracks, beforeResolved } = seedTwoTakeCompTrack();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'consolidateSelection',
                payload: { trackId: 'track-1', startBeat: 2, endBeat: 6 },
            });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            const afterClips = afterTracks[0]!.clips;
            expect(afterClips).toHaveLength(3);
            const leftClip = afterClips.find((clip) => clip.startBeat === 0 && clip.endBeat === 2)!;
            const bouncedClip = afterClips.find((clip) => clip.startBeat === 2 && clip.endBeat === 6)!;
            const rightClip = afterClips.find((clip) => clip.startBeat === 6 && clip.endBeat === 8)!;
            expect(leftClip.id).toBe('source');
            expect(bouncedClip.id).not.toBe('source');
            expect(rightClip.id).not.toBe('source');
            expect(rightClip.id).not.toBe(bouncedClip.id);

            const afterLanes = structuredClone(takeLaneStore.value?.lanes ?? []);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(
                afterLanes.flatMap((lane) => lane.activeCompRegions).every((r) => r.endBeat <= 2 || r.startBeat >= 6)
            ).toBe(true);

            const afterResolved = resolveClipsWithComping('track-1', afterClips);
            expect(
                afterResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioBufferId: clip.audioBufferId,
                    audioOffsetBeats: clip.audioOffsetBeats,
                }))
            ).toEqual([
                {
                    id: leftClip.id,
                    startBeat: 0,
                    endBeat: 2,
                    audioBufferId: 'buffer-1',
                    audioOffsetBeats: 1,
                },
                {
                    id: bouncedClip.id,
                    startBeat: 2,
                    endBeat: 6,
                    audioBufferId: bouncedClip.audioBufferId,
                    audioOffsetBeats: bouncedClip.audioOffsetBeats,
                },
                {
                    id: rightClip.id,
                    startBeat: 6,
                    endBeat: 8,
                    audioBufferId: 'buffer-1',
                    audioOffsetBeats: 15,
                },
            ]);

            await undo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
            expect(rawTakeLanes()).toEqual(seededLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(beforeResolved);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTracks);
            expect(takeLaneStore.value?.lanes).toEqual(afterLanes);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(afterResolved);
        });

        it('keeps the surviving right take audible on right-edge crossing consolidateSelection and replays Undo/Redo', async () => {
            const { seededLanes, beforeTracks, beforeResolved } = seedTwoTakeCompTrack();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'consolidateSelection',
                payload: { trackId: 'track-1', startBeat: 0, endBeat: 4 },
            });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            const afterClips = afterTracks[0]!.clips;
            expect(afterClips).toHaveLength(2);
            const bouncedClip = afterClips.find((clip) => clip.startBeat === 0 && clip.endBeat === 4)!;
            const rightClip = afterClips.find((clip) => clip.startBeat === 4 && clip.endBeat === 8)!;
            expect(bouncedClip.id).not.toBe('source');
            expect(rightClip.id).not.toBe('source');
            expect(rightClip.id).not.toBe(bouncedClip.id);

            const afterLanes = structuredClone(takeLaneStore.value?.lanes ?? []);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(afterLanes.flatMap((lane) => lane.activeCompRegions).every((r) => r.startBeat >= 4)).toBe(true);

            const afterResolved = resolveClipsWithComping('track-1', afterClips);
            expect(
                afterResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioBufferId: clip.audioBufferId,
                    audioOffsetBeats: clip.audioOffsetBeats,
                }))
            ).toEqual([
                {
                    id: bouncedClip.id,
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId: bouncedClip.audioBufferId,
                    audioOffsetBeats: bouncedClip.audioOffsetBeats,
                },
                {
                    id: rightClip.id,
                    startBeat: 4,
                    endBeat: 8,
                    audioBufferId: 'buffer-1',
                    audioOffsetBeats: 13,
                },
            ]);

            await undo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
            expect(rawTakeLanes()).toEqual(seededLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(beforeResolved);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTracks);
            expect(takeLaneStore.value?.lanes).toEqual(afterLanes);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(afterResolved);
        });

        it('keeps the surviving left take audible on left-edge crossing consolidateSelection and replays Undo/Redo', async () => {
            const { seededLanes, beforeTracks, beforeResolved } = seedTwoTakeCompTrack();

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'consolidateSelection',
                payload: { trackId: 'track-1', startBeat: 4, endBeat: 8 },
            });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            const afterClips = afterTracks[0]!.clips;
            expect(afterClips).toHaveLength(2);
            const leftClip = afterClips.find((clip) => clip.startBeat === 0 && clip.endBeat === 4)!;
            const bouncedClip = afterClips.find((clip) => clip.startBeat === 4 && clip.endBeat === 8)!;
            expect(leftClip.id).toBe('source');
            expect(bouncedClip.id).not.toBe('source');

            const afterLanes = structuredClone(takeLaneStore.value?.lanes ?? []);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(afterLanes.flatMap((lane) => lane.activeCompRegions).every((r) => r.endBeat <= 4)).toBe(true);

            const afterResolved = resolveClipsWithComping('track-1', afterClips);
            expect(
                afterResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioBufferId: clip.audioBufferId,
                    audioOffsetBeats: clip.audioOffsetBeats,
                }))
            ).toEqual([
                {
                    id: leftClip.id,
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId: 'buffer-1',
                    audioOffsetBeats: 1,
                },
                {
                    id: bouncedClip.id,
                    startBeat: 4,
                    endBeat: 8,
                    audioBufferId: bouncedClip.audioBufferId,
                    audioOffsetBeats: bouncedClip.audioOffsetBeats,
                },
            ]);

            await undo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
            expect(rawTakeLanes()).toEqual(seededLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(beforeResolved);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTracks);
            expect(takeLaneStore.value?.lanes).toEqual(afterLanes);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(afterResolved);
        });

        it('trims an overhanging comp region on an untouched clip when consolidating a separate full clip (#9042)', async () => {
            const clipA = ClipDummy.create({
                id: 'clip-a',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: 0,
                audioOffsetSeconds: 0,
            });
            const clipB = ClipDummy.create({
                id: 'clip-b',
                trackId: 'track-1',
                startBeat: 4,
                endBeat: 8,
                audioOffsetBeats: 0,
                audioOffsetSeconds: 0,
            });
            trackStore.set({
                tracks: [
                    {
                        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                        clips: [clipA, clipB],
                    },
                    createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            const seededLanes = [
                {
                    id: 'lane-track-1',
                    trackId: 'track-1',
                    takes: [
                        {
                            id: 'take-a',
                            clipId: 'clip-a',
                            name: 'Take A',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                            sourceOffsetBeats: 1,
                        },
                        {
                            id: 'take-b',
                            clipId: 'clip-b',
                            name: 'Take B',
                            startBeat: 4,
                            endBeat: 8,
                            selected: false,
                            sourceOffsetBeats: 2,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-a' }],
                },
            ];
            takeLaneStore.set({ lanes: seededLanes });
            flushAutomergeStorageWrites();

            const beforeTracks = rawTracks();
            const beforeResolved = resolveClipsWithComping('track-1', beforeTracks[0]!.clips);
            expect(
                beforeResolved.map((clip) => ({ id: clip.id, startBeat: clip.startBeat, endBeat: clip.endBeat }))
            ).toEqual([{ id: 'clip-a', startBeat: 0, endBeat: 4 }]);

            vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
            await executeAppAction({
                type: 'consolidateSelection',
                payload: { trackId: 'track-1', startBeat: 4, endBeat: 8 },
            });
            flushAutomergeStorageWrites();

            const afterTracks = rawTracks();
            const afterClips = afterTracks[0]!.clips;
            expect(afterClips).toHaveLength(2);
            const bouncedClip = afterClips.find((clip) => clip.startBeat === 4 && clip.endBeat === 8)!;
            expect(bouncedClip.id).not.toBe('clip-b');

            const afterLanes = structuredClone(takeLaneStore.value?.lanes ?? []);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(afterLanes).toEqual([
                {
                    id: 'lane-track-1',
                    trackId: 'track-1',
                    takes: [seededLanes[0]!.takes[0]!],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-a' }],
                },
            ]);

            const afterResolved = resolveClipsWithComping('track-1', afterClips);
            expect(
                afterResolved.map((clip) => ({
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    audioBufferId: clip.audioBufferId,
                }))
            ).toEqual([
                { id: 'clip-a', startBeat: 0, endBeat: 4, audioBufferId: 'buffer-1' },
                { id: bouncedClip.id, startBeat: 4, endBeat: 8, audioBufferId: bouncedClip.audioBufferId },
            ]);

            await undo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(beforeTracks);
            expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
            expect(rawTakeLanes()).toEqual(seededLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(beforeResolved);

            await redo();
            flushAutomergeStorageWrites();
            expect(rawTracks()).toEqual(afterTracks);
            expect(takeLaneStore.value?.lanes).toEqual(afterLanes);
            expect(rawTakeLanes()).toEqual(afterLanes);
            expect(resolveClipsWithComping('track-1', rawTracks()[0]!.clips)).toEqual(afterResolved);
        });
    });
});
