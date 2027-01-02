import { clone, getHeads } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    hasForeignPendingWritesForOwner,
    hasOwnedPendingAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    cacheAudioBuffer,
    configureAudioDeviceRuntimeSink,
    getCachedAudioBuffer,
    getCompensationDelay,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { createAutomationLane } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    isAppActionConflictError,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    arrangementStore,
    defaultArrangementId,
    defaultProjectStoreState,
    projectStore,
} from '#/modules/Project/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { setNotificationEventBus, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Track } from '../../../models/Track';
import { gainEnvelopeStore } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../arrangementEventBus';
import { createTrack } from '../../createTrack';
import { getArrangementHandlers } from '../../getArrangementHandlers';
import { resolveClipsWithComping } from '../../resolveComping';
import {
    BOUNCE_OUTPUT_MISMATCH_PREFIX,
    BOUNCE_SOURCE_CHANGED_MESSAGE,
    BOUNCE_SOURCE_CHANGED_REASON,
} from '../bounceAuthorityConstants';
import { bounceInPlace } from '../bounceInPlace';
import { bounceTrack, type BounceOptions } from '../bounceTrack';
import { captureBounceTrackSource } from '../captureBounceTrackSource';
import { renderTrackOffline } from '../renderOffline';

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

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillAudioEngineToken();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
});

const notifications: NotifyPayload[] = [];
let publicationFault: 'none' | 'late-source' | 'late-modulation' = 'none';
let publicationFaultCalls = 0;

type RawRoot = {
    tracks?: { tracks: Track[] };
    modulation?: { modulators: unknown[] };
    transport?: Record<string, unknown>;
};

const BOUNCE_NEW_TRACK: BounceOptions = {
    includeInserts: true,
    includeSends: false,
    includeAutomation: true,
    normalization: 'protection',
    tailHandling: 'off',
    destination: 'new-track',
};

const BOUNCE_REPLACE: BounceOptions = {
    includeInserts: true,
    includeSends: false,
    includeAutomation: true,
    normalization: 'protection',
    tailHandling: 'off',
    destination: 'replace',
};

function rawTracks(): Track[] {
    return structuredClone(getCrdtDoc<RawRoot>('root')?.tracks?.tracks ?? []);
}

function updateFixtureTrack(tracks: Track[], id: string, update: (track: Track) => Track): Track[] {
    return tracks.map((track) => (track.id === id ? update(track) : track));
}

function pcmBuffer(length = 48000, sampleRate = 48000): AudioBuffer {
    const data = new Float32Array(length);
    for (let frame = 0; frame < length; frame++) {
        data[frame] = 0.25;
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

function switchToOtherProject(): Track[] {
    const replacement = createTrack({ id: 'project-b-track', name: 'Project B Track', kind: 'audio' });
    removeCrdtDoc('root');
    createCrdtDoc('root');
    takeLaneStore.hydrate();
    projectStore.set({ ...structuredClone(defaultProjectStoreState), createdAt: Date.now() + 99_999 });
    trackStore.set({
        tracks: [replacement],
        selectedTrackId: replacement.id,
        ghostClips: [],
    });
    takeLaneStore.set({
        lanes: [
            {
                id: 'project-b-lane',
                trackId: replacement.id,
                takes: [{ id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 4, selected: true }],
                activeCompRegions: [],
            },
        ],
    });
    clearUndoHistory();
    flushAutomergeStorageWrites();
    return rawTracks();
}

beforeEach(() => {
    vi.clearAllMocks();
    publicationFault = 'none';
    publicationFaultCalls = 0;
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
    resetCrdtProjectAuthority('bounce track async authority test');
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
            if (publicationFault === 'late-source') {
                publicationFaultCalls++;
                publicationFault = 'none';
                mutateCrdtDoc<RawRoot>({
                    id: 'root',
                    changeFn: (document) => {
                        const target = document.tracks?.tracks.find((candidate) => candidate.id === 'track-1');
                        const clip = target?.clips[0];
                        if (clip) {
                            clip.audioOffsetSeconds = 4;
                        }
                    },
                });
            } else if (publicationFault === 'late-modulation') {
                publicationFaultCalls++;
                publicationFault = 'none';
                mutateCrdtDoc<RawRoot>({
                    id: 'root',
                    changeFn: (document) => {
                        document.modulation = {
                            modulators: [
                                {
                                    id: 'late-mod',
                                    name: 'Late LFO',
                                    trackId: 'track-1',
                                    kind: 'lfo',
                                    config: {
                                        kind: 'lfo',
                                        waveform: 'sine',
                                        rate: 2,
                                        sync: false,
                                        phase: 0,
                                        depth: 0.5,
                                    },
                                    mappings: [
                                        {
                                            targetTrackId: 'track-1',
                                            targetDeviceId: 'dev-1',
                                            targetParamId: 'gain',
                                            amount: 0.5,
                                        },
                                    ],
                                    enabled: true,
                                },
                            ],
                        };
                    },
                });
            }
            mutateCrdtDoc({ id: docId, changeFn, beforeChange, localSlots: changedKeys, message, snapshotTransaction });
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
    transportStore.set({ ...defaultTransportState, tempo: 120 });
    tempoMapStore.set({ changes: [] });
    automationStore.set({ lanes: [] });
    modulationStore.set({ modulators: [] });
    gainEnvelopeStore.set({ envelopes: {} });
    takeLaneStore.set({ lanes: [] });
    sidechainStore.set({ routes: [] });

    trackStore.set({
        tracks: [
            createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
            {
                ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
                gain: 0.5,
                pan: -20,
                clips: [
                    ClipDummy.create({
                        id: 'source',
                        trackId: 'track-1',
                        startBeat: 0,
                        endBeat: 4,
                        audioBufferId: 'buffer-1',
                        audioOffsetSeconds: 1,
                    }),
                ],
                devices: [{ id: 'dev-1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
            },
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });
    cache.mockClear();
});

afterEach(() => {
    publicationFault = 'none';
    vi.restoreAllMocks();
    flushAutomergeStorageWrites();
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

describe('bounceTrack async authority and source guards', () => {
    it.each([
        ['new-track', BOUNCE_NEW_TRACK],
        ['replace', BOUNCE_REPLACE],
    ] as const)(
        'aborts %s bounce without mutating a newly opened project or caching stale buffers',
        async (_label, options) => {
            const gate = gateRender();
            const pending = bounceTrack('track-1', options);
            await gate.entered;

            const projectBTracks = switchToOtherProject();

            gate.release(pcmBuffer());
            const didWrite = await pending;
            flushAutomergeStorageWrites();

            expect(didWrite).toBe(false);
            expect(rawTracks()).toEqual(projectBTracks);
            expect(trackStore.value?.tracks).toEqual(projectBTracks);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
            expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
        }
    );

    it.each(['bounceToNewTrack', 'bounceInPlace'] as const)(
        'aborts %s command when project root switches during render',
        async (type) => {
            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1' } });
            await gate.entered;

            const projectBTracks = switchToOtherProject();

            gate.release(pcmBuffer());
            await pending;
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(projectBTracks);
            expect(trackStore.value?.tracks).toEqual(projectBTracks);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
        }
    );

    it.each([
        ['new-track', BOUNCE_NEW_TRACK],
        ['replace', BOUNCE_REPLACE],
    ] as const)(
        'aborts %s bounce when the target track is deleted during render (never splices at index 0)',
        async (_label, options) => {
            const gate = gateRender();
            const pending = bounceTrack('track-1', options);
            await gate.entered;

            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } });
            flushAutomergeStorageWrites();
            const tracksAfterDelete = rawTracks();
            expect(tracksAfterDelete.map((track) => track.id)).toEqual(['peer']);
            const undoBefore = undoStore.value?.past.length ?? 0;

            gate.release(pcmBuffer());
            const didWrite = await pending;
            flushAutomergeStorageWrites();

            expect(didWrite).toBe(false);
            expect(rawTracks()).toEqual(tracksAfterDelete);
            expect(trackStore.value?.tracks).toEqual(tracksAfterDelete);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(undoBefore);
            expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
        }
    );

    it.each([
        'clip-edit',
        'device-edit',
        'root-replacement',
        'project-identity',
        'arrangement',
        'automation',
        'gain-envelope',
        'modulation',
        'buffer',
        'cancel',
    ] as const)('refuses held bounceInPlace after %s without mutating tracks or caching buffers', async (change) => {
        const gate = gateRender();
        const controller = new AbortController();
        const pending = executeAppAction(
            { type: 'bounceInPlace', payload: { trackId: 'track-1' } },
            { signal: controller.signal }
        );
        await gate.entered;

        if (change === 'clip-edit') {
            await executeAppAction({
                type: 'slipClipContent',
                payload: { clipId: 'source', clipType: 'audio', offset: 3 },
            });
        } else if (change === 'device-edit') {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    devices: [{ ...track.devices[0]!, bypassed: true }],
                })),
            });
        } else if (change === 'root-replacement') {
            const doc = getCrdtDoc('root');
            if (!doc) {
                throw new Error('Expected root');
            }
            replaceCrdtDoc({ id: 'root', doc: clone(doc) });
        } else if (change === 'project-identity') {
            projectStore.set({ ...projectStore.value!, createdAt: projectStore.value!.createdAt + 1 });
        } else if (change === 'arrangement') {
            arrangementStore.set({
                activeArrangementId: 'replacement-arrangement',
                arrangements: [
                    ...arrangementStore.value!.arrangements,
                    { ...arrangementStore.value!.arrangements[0]!, id: 'replacement-arrangement' },
                ],
            });
        } else if (change === 'automation') {
            const lane = createAutomationLane('track-1', 'gain', 'Gain');
            lane.points = [{ beat: 0, value: 0.25, curve: 'linear', tension: 0 }];
            automationStore.set({ lanes: [lane] });
        } else if (change === 'gain-envelope') {
            gainEnvelopeStore.set({
                envelopes: {
                    source: {
                        clipId: 'source',
                        enabled: true,
                        points: [{ id: 'pt-1', beatOffset: 1, gainDb: -6 }],
                    },
                },
            });
        } else if (change === 'modulation') {
            modulationStore.set({
                modulators: [
                    {
                        id: 'mod-1',
                        name: 'LFO 1',
                        trackId: 'track-1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 2, sync: false, phase: 0, depth: 0.5 },
                        mappings: [
                            {
                                targetTrackId: 'track-1',
                                targetDeviceId: 'dev-1',
                                targetParamId: 'gain',
                                amount: 0.5,
                            },
                        ],
                        enabled: true,
                    },
                ],
            });
        } else if (change === 'buffer') {
            cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });
            cache.mockClear();
        } else {
            controller.abort();
        }

        flushAutomergeStorageWrites();
        const expected = rawTracks();
        const expectedProjection = structuredClone(trackStore.value?.tracks ?? []);
        const historyBefore = structuredClone(actionHistoryStore.value?.entries ?? []);
        const undoBefore = undoStore.value?.past.length ?? 0;

        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(expected);
        expect(trackStore.value?.tracks).toEqual(expectedProjection);
        expect(actionHistoryStore.value?.entries).toEqual(historyBefore);
        expect(undoStore.value?.past).toHaveLength(undoBefore);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications.some((notice) => notice.message === BOUNCE_SOURCE_CHANGED_MESSAGE)).toBe(true);
    });

    it('refuses held bounceInPlace after an equal-state CRDT A-B-A edit via revision history', async () => {
        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;
        const before = rawTracks();

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
        });
        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.25, gain: 0.5 },
        });
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);

        const undoBefore = undoStore.value?.past.length ?? 0;
        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(undoBefore);
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('refuses held bounceInPlace when a 2-hop transitive peer leader automation lane changes during render', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: [...state.tracks, createTrack({ id: 'peer-2', name: 'Peer 2', kind: 'audio' })],
        });
        const peerRoot = createAutomationLane('peer-2', 'gain', 'Peer 2 Gain');
        peerRoot.points = [{ beat: 0, value: 0.9, curve: 'linear', tension: 0 }];
        const peerMid = {
            ...createAutomationLane('peer', 'gain', 'Peer Gain'),
            linkedLaneId: peerRoot.id,
        };
        const targetFollower = {
            ...createAutomationLane('track-1', 'gain', 'Target Gain'),
            linkedLaneId: peerMid.id,
        };
        automationStore.set({ lanes: [peerRoot, peerMid, targetFollower] });
        flushAutomergeStorageWrites();

        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;

        const updatedRoot = {
            ...peerRoot,
            points: [{ beat: 0, value: 0.2, curve: 'linear' as const, tension: 0 }],
        };
        automationStore.set({ lanes: [updatedRoot, peerMid, targetFollower] });
        flushAutomergeStorageWrites();
        const expected = rawTracks();

        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(expected);
        expect(automationStore.value?.lanes[0]?.points[0]?.value).toBe(0.2);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each(['bounceInPlace', 'bounceToNewTrack'] as const)(
        'forwards AbortSignal to renderTrackOffline and aborts %s cleanly when cancelled mid-render',
        async (type) => {
            const before = rawTracks();
            const gate = gateRender();
            const controller = new AbortController();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1' } }, { signal: controller.signal });
            await gate.entered;

            expect(renderTrackOffline).toHaveBeenCalledWith(
                expect.anything(),
                0,
                4,
                expect.objectContaining({ abortSignal: controller.signal })
            );

            controller.abort();
            gate.release(pcmBuffer());
            await pending;
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(before);
            expect(trackStore.value?.tracks).toEqual(before);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
        }
    );

    it('refuses late pre-hydration root.modulation mutation at CRDT commit for bounceInPlace', async () => {
        const before = rawTracks();
        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;
        publicationFault = 'late-modulation';
        gate.release(pcmBuffer());

        await expect(pending).rejects.toSatisfy(isAppActionConflictError);
        expect(publicationFaultCalls).toBe(1);
        expect(rawTracks()).toEqual(before);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each(['bounceInPlace', 'bounceToNewTrack'] as const)(
        'commits %s cleanly when tracks hold legacy-filled built-in compressor parameter defaults',
        async (type) => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    devices: [
                        {
                            id: `comp-${track.id}`,
                            name: 'Compressor',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                })),
            });
            flushAutomergeStorageWrites();
            trackStore.hydrate();
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({ 'comp-auto-makeup': 1 });
            expect(rawTracks()[0]?.devices[0]?.parameterValues).toEqual({});

            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1' } });
            await gate.entered;
            const rendered = pcmBuffer();
            gate.release(rendered);
            await pending;
            flushAutomergeStorageWrites();

            expect(cache).toHaveBeenCalledTimes(1);
            expect(undoStore.value?.past).toHaveLength(1);
            const expectedTrackCount = type === 'bounceToNewTrack' ? 3 : 2;
            expect(rawTracks()).toHaveLength(expectedTrackCount);
            const bouncedTrackIndex = type === 'bounceToNewTrack' ? 2 : 1;
            expect(rawTracks()[bouncedTrackIndex]?.devices).toEqual([]);
        }
    );

    it.each(['bounceInPlace', 'bounceToNewTrack'] as const)(
        'commits %s cleanly when an untouched peer holds a legacy rescaled limiter or explicitly stored auto-makeup',
        async (type) => {
            mutateCrdtDoc<RawRoot>({
                id: 'root',
                changeFn: (document) => {
                    const peer = document.tracks?.tracks.find((candidate) => candidate.id === 'peer');
                    if (peer) {
                        peer.devices = [
                            {
                                id: 'legacy-lim',
                                name: 'Brick Wall Limiter',
                                type: 'faust-brick-wall-limiter',
                                bypassed: false,
                                parameterValues: { release: 0.1 },
                            },
                            {
                                id: 'explicit-comp',
                                name: 'Compressor',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: { 'comp-auto-makeup': 1 },
                            },
                        ];
                    }
                },
            });
            trackStore.hydrate();
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({ release: 100 });
            expect(rawTracks()[0]?.devices[0]?.parameterValues).toEqual({ release: 0.1 });
            expect(rawTracks()[0]?.devices[1]?.parameterValues).toEqual({ 'comp-auto-makeup': 1 });

            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1' } });
            await gate.entered;
            gate.release(pcmBuffer());
            await pending;
            flushAutomergeStorageWrites();

            expect(cache).toHaveBeenCalledTimes(1);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(rawTracks()[0]?.devices[0]?.parameterValues).toEqual({ release: 0.1 });
            expect(rawTracks()[0]?.devices[1]?.parameterValues).toEqual({ 'comp-auto-makeup': 1 });
        }
    );

    it('refuses held bounceInPlace when a peer track gains a latency-producing device during render', async () => {
        const beforeDelay = getCompensationDelay('track-1');
        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;

        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                devices: [
                    {
                        id: 'latency-dev',
                        name: 'Compressor',
                        type: 'builtin-compressor',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            })),
        });
        flushAutomergeStorageWrites();
        expect(getCompensationDelay('track-1')).toBeGreaterThan(beforeDelay);
        const expected = rawTracks();
        const expectedProjection = structuredClone(trackStore.value?.tracks ?? []);

        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(expected);
        expect(trackStore.value?.tracks).toEqual(expectedProjection);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it.each(['bounceInPlace', 'bounceToNewTrack'] as const)(
        'refuses late source mutation at CRDT commit for %s without caching buffers or filing undo',
        async (type) => {
            const before = rawTracks();
            const gate = gateRender();
            const pending = executeAppAction({ type, payload: { trackId: 'track-1' } });
            await gate.entered;
            publicationFault = 'late-source';
            gate.release(pcmBuffer());

            await expect(pending).rejects.toSatisfy(isAppActionConflictError);
            expect(publicationFaultCalls).toBe(1);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);

            const expected = structuredClone(before);
            expected[1]!.clips[0]!.audioOffsetSeconds = 4;
            expect(rawTracks()).toEqual(expected);
            expect(trackStore.value?.tracks).toEqual(expected);
        }
    );

    it('commits bounceToNewTrack after unrelated peer rename and save timestamp, and supports Undo/Redo', async () => {
        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceToNewTrack', payload: { trackId: 'track-1' } });
        await gate.entered;

        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'peer', name: 'Peer Renamed' } });
        projectStore.set({ ...projectStore.value!, updatedAt: projectStore.value!.updatedAt + 1000 });
        flushAutomergeStorageWrites();
        const before = rawTracks();
        expect(before[1]?.clips[0]?.muted).toBe(false);

        const rendered = pcmBuffer();
        gate.release(rendered);
        await pending;
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after).toHaveLength(3);
        expect(after[0]?.name).toBe('Peer Renamed');
        expect(after[1]?.id).toBe('track-1');
        expect(after[1]?.muted).toBe(false);
        expect(after[1]?.clips[0]?.muted).toBe(true);
        expect(after[2]?.name).toBe('Source (bounce)');
        expect(after[2]?.muted).toBe(false);
        expect(after[2]?.clips[0]?.muted).toBe(false);
        const bufferId = after[2]?.clips[0]?.audioBufferId;
        expect(bufferId).toBeDefined();
        expect(getCachedAudioBuffer({ bufferId: bufferId! })).toBe(rendered);
        expect(undoStore.value?.past).toHaveLength(2);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });

    it('commits bounceInPlace with mixer automation retirement and supports full Undo/Redo', async () => {
        const gainLane = createAutomationLane('track-1', 'gain', 'Gain');
        gainLane.points = [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }];
        automationStore.set({ lanes: [gainLane] });
        flushAutomergeStorageWrites();
        const before = rawTracks();

        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;

        const rendered = pcmBuffer();
        gate.release(rendered);
        await pending;
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after[1]?.gain).toBe(1);
        expect(after[1]?.pan).toBe(0);
        expect(after[1]?.devices).toEqual([]);
        expect(after[1]?.clips).toHaveLength(1);
        expect(after[1]?.clips[0]?.id).not.toBe('source');
        expect(automationStore.value?.lanes).toEqual([]);
        const bufferId = after[1]?.clips[0]?.audioBufferId;
        expect(getCachedAudioBuffer({ bufferId: bufferId! })).toBe(rendered);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);
        expect(automationStore.value?.lanes).toEqual([gainLane]);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
        expect(automationStore.value?.lanes).toEqual([]);
    });

    it('aborts consolidateAllTracks cleanly if project root switches mid-loop', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
            })),
        });
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-peer',
                    trackId: 'peer',
                    takes: [
                        { id: 'take-peer', clipId: 'peer-clip', name: 'P', startBeat: 0, endBeat: 4, selected: true },
                    ],
                    activeCompRegions: [],
                },
            ],
        });
        flushAutomergeStorageWrites();

        const secondEntered = Promise.withResolvers<void>();
        const secondRelease = Promise.withResolvers<AudioBuffer | null>();
        vi.mocked(renderTrackOffline)
            .mockResolvedValueOnce(pcmBuffer())
            .mockImplementationOnce(() => {
                secondEntered.resolve();
                return secondRelease.promise;
            });

        const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        await secondEntered.promise;

        const projectBTracks = switchToOtherProject();
        const projectBLanes = structuredClone(takeLaneStore.value?.lanes ?? []);

        secondRelease.resolve(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(projectBTracks);
        expect(trackStore.value?.tracks).toEqual(projectBTracks);
        expect(takeLaneStore.value?.lanes).toEqual(projectBLanes);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('aborts consolidateAllTracks without caching buffers when AbortSignal cancels mid-loop', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
            })),
        });
        flushAutomergeStorageWrites();
        const before = rawTracks();

        const secondEntered = Promise.withResolvers<void>();
        const secondRelease = Promise.withResolvers<AudioBuffer | null>();
        vi.mocked(renderTrackOffline)
            .mockResolvedValueOnce(pcmBuffer())
            .mockImplementationOnce(() => {
                secondEntered.resolve();
                return secondRelease.promise;
            });

        const controller = new AbortController();
        const pending = executeAppAction(
            { type: 'consolidateAllTracks', payload: undefined },
            { signal: controller.signal }
        );
        await secondEntered.promise;
        controller.abort();
        secondRelease.resolve(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('refuses a track inside consolidateAllTracks when its clip gain envelope changes during render', async () => {
        const gate = gateRender();
        const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        await gate.entered;
        const before = rawTracks();

        gainEnvelopeStore.set({
            envelopes: {
                source: {
                    clipId: 'source',
                    enabled: true,
                    points: [{ id: 'pt-consolidate', beatOffset: 1, gainDb: -3 }],
                },
            },
        });

        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('publishes all consolidated track buffers once consolidateAllTracks commits cleanly', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
            })),
        });
        flushAutomergeStorageWrites();

        const firstBuffer = pcmBuffer();
        const secondBuffer = pcmBuffer();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(firstBuffer).mockResolvedValueOnce(secondBuffer);

        await executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(cache).toHaveBeenCalledTimes(2);
        expect(getCachedAudioBuffer({ bufferId: after[0]!.clips[0]!.audioBufferId! })).toBe(firstBuffer);
        expect(getCachedAudioBuffer({ bufferId: after[1]!.clips[0]!.audioBufferId! })).toBe(secondBuffer);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('keeps upstream tracks and buffers intact in Phase 1 while downstream tracks render during consolidateAllTracks', async () => {
        const peerBuffer = pcmBuffer();
        cacheAudioBuffer({ bufferId: 'buffer-peer', buffer: peerBuffer });
        cache.mockClear();

        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                outputId: 'track-1',
                clips: [
                    ClipDummy.create({
                        id: 'peer-clip',
                        trackId: 'peer',
                        startBeat: 0,
                        endBeat: 4,
                        audioBufferId: 'buffer-peer',
                    }),
                ],
            })),
        });
        flushAutomergeStorageWrites();

        let observedPeerClipDuringSecondRender: string | undefined;
        let observedPeerBufferDuringSecondRender: AudioBuffer | null | undefined;
        const firstRendered = pcmBuffer();
        const secondRendered = pcmBuffer();
        vi.mocked(renderTrackOffline)
            .mockResolvedValueOnce(firstRendered)
            .mockImplementationOnce(async () => {
                const livePeerClip = trackStore.value?.tracks[0]?.clips[0];
                observedPeerClipDuringSecondRender = livePeerClip?.audioBufferId;
                if (livePeerClip?.audioBufferId) {
                    observedPeerBufferDuringSecondRender = getCachedAudioBuffer({
                        bufferId: livePeerClip.audioBufferId,
                    });
                }
                return secondRendered;
            });

        await executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        flushAutomergeStorageWrites();

        expect(observedPeerClipDuringSecondRender).toBe('buffer-peer');
        expect(observedPeerBufferDuringSecondRender).toBe(peerBuffer);
        expect(cache).toHaveBeenCalledTimes(2);
        const after = rawTracks();
        expect(getCachedAudioBuffer({ bufferId: after[0]!.clips[0]!.audioBufferId! })).toBe(firstRendered);
        expect(getCachedAudioBuffer({ bufferId: after[1]!.clips[0]!.audioBufferId! })).toBe(secondRendered);
    });

    it.each(['edit-second-track', 'delete-second-track'] as const)(
        'aborts entire consolidateAllTracks atomically when %s happens mid-loop',
        async (mutation) => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                    ...track,
                    clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
                })),
            });
            flushAutomergeStorageWrites();

            const secondEntered = Promise.withResolvers<void>();
            const secondRelease = Promise.withResolvers<AudioBuffer | null>();
            vi.mocked(renderTrackOffline)
                .mockResolvedValueOnce(pcmBuffer())
                .mockImplementationOnce(() => {
                    secondEntered.resolve();
                    return secondRelease.promise;
                });

            const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
            await secondEntered.promise;

            if (mutation === 'edit-second-track') {
                await executeAppAction({
                    type: 'setTrackGain',
                    payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
                });
            } else {
                await executeAppAction({ type: 'removeTrack', payload: { trackId: 'track-1' } });
            }
            flushAutomergeStorageWrites();
            const expectedAfterConcurrent = rawTracks();
            const undoBefore = undoStore.value?.past.length ?? 0;

            secondRelease.resolve(pcmBuffer());
            await pending;
            flushAutomergeStorageWrites();

            expect(rawTracks()).toEqual(expectedAfterConcurrent);
            expect(trackStore.value?.tracks).toEqual(expectedAfterConcurrent);
            expect(rawTracks()[0]?.clips[0]?.id).toBe('peer-clip');
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(undoBefore);
        }
    );

    it('refuses consolidateAllTracks after an equal-state CRDT A-B-A edit during render', async () => {
        const gate = gateRender();
        const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        await gate.entered;
        const before = rawTracks();

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
        });
        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.25, gain: 0.5 },
        });
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(before);
        const undoBefore = undoStore.value?.past.length ?? 0;

        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(undoBefore);
    });

    it.each(['late-source', 'late-modulation'] as const)(
        'refuses consolidateAllTracks on %s pre-hydration CRDT commit mutation',
        async (fault) => {
            const before = rawTracks();
            const gate = gateRender();
            const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
            await gate.entered;
            publicationFault = fault;
            gate.release(pcmBuffer());

            await expect(pending).rejects.toSatisfy(isAppActionConflictError);
            expect(publicationFaultCalls).toBe(1);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
            expect(rawTracks()[1]?.clips[0]?.id).toBe(before[1]?.clips[0]?.id);
        }
    );

    it('commits bounceInPlace when an untouched peer omits defaulted CRDT fields including devices, sends, and outputId', async () => {
        mutateCrdtDoc<{ tracks?: { tracks: Array<Record<string, unknown>> } }>({
            id: 'root',
            changeFn: (doc) => {
                const peer = doc.tracks?.tracks[0];
                if (peer) {
                    delete peer.devices;
                    delete peer.sends;
                    delete peer.outputId;
                    delete peer.parentId;
                }
            },
        });
        trackStore.hydrate();

        const gate = gateRender();
        const pending = executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        await gate.entered;
        gate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(cache).toHaveBeenCalledTimes(1);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(rawTracks()[1]?.clips[0]?.id).not.toBe('source');
    });

    it('commits replace bounce when target omits defaulted notes, keeps unseen forward-compatible send row, and preserves legacy rescaled device with includeInserts: false', async () => {
        mutateCrdtDoc<{ tracks?: { tracks: Array<Record<string, unknown>> } }>({
            id: 'root',
            changeFn: (doc) => {
                const target = doc.tracks?.tracks[1];
                if (target) {
                    delete target.notes;
                    target.sends = [{ busId: 'future-bus', unknownFutureField: true }];
                    target.devices = [
                        {
                            id: 'legacy-limiter-target',
                            name: 'Limiter',
                            type: 'faust-brick-wall-limiter',
                            bypassed: false,
                            parameterValues: { release: 0.1 },
                        },
                        {
                            id: 'future-unrecognized-device',
                            futureSchemaVersion: 99,
                        },
                    ];
                }
            },
        });
        trackStore.hydrate();

        const gate = gateRender();
        let capturedValidation: HandlerCommitValidation | undefined;
        const pending = bounceTrack('track-1', {
            ...BOUNCE_REPLACE,
            includeInserts: false,
            onCommitValidation: (validation) => {
                capturedValidation = validation;
            },
        });
        await gate.entered;
        gate.release(pcmBuffer());
        await expect(pending).resolves.toBe(true);
        flushAutomergeStorageWrites();

        const committedRoot = getCrdtDoc<Record<string, unknown>>('root');
        expect(committedRoot).toBeDefined();
        expect(capturedValidation?.validateDocument(committedRoot!)).toBeNull();
        expect(rawTracks()[1]?.devices).toEqual([
            expect.objectContaining({ id: 'legacy-limiter-target', parameterValues: { release: 0.1 } }),
            { id: 'future-unrecognized-device', futureSchemaVersion: 99 },
        ]);
        expect(rawTracks()[1]?.sends).toEqual([
            { busId: 'future-bus', level: 0, preFader: false, unknownFutureField: true },
        ]);
    });

    it('refuses bounceInPlace when a foreign open transaction holds uncommitted writes on root', async () => {
        const before = rawTracks();
        const foreignTx = runWithAutomergeStorageTransaction(undefined, () => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    clips: [{ ...track.clips[0]!, audioOffsetSeconds: 9 }],
                })),
            });
        });
        if (foreignTx.status === 'threw') {
            throw foreignTx.error;
        }

        await executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        foreignTx.abort();
        flushAutomergeStorageWrites();

        expect(renderTrackOffline).not.toHaveBeenCalled();
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(rawTracks()).toEqual(before);
    });

    it.each([
        ['bounceInPlace', 'peer-clip'],
        ['bounceInPlace', 'peer-rename'],
        ['bounceToNewTrack', 'peer-clip'],
        ['bounceToNewTrack', 'peer-rename'],
        ['consolidateAllTracks', 'peer-clip'],
        ['consolidateAllTracks', 'peer-rename'],
    ] as const)(
        'refuses %s when a foreign open transaction stages %s on unrelated peer during render',
        async (actionType, foreignEdit) => {
            const before = rawTracks();
            const gate = gateRender();
            let pending: Promise<void>;
            if (actionType === 'consolidateAllTracks') {
                pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
            } else {
                pending = executeAppAction({ type: actionType, payload: { trackId: 'track-1' } });
            }
            await gate.entered;

            const foreignTx = runWithAutomergeStorageTransaction(undefined, () => {
                const state = trackStore.value!;
                trackStore.set({
                    ...state,
                    tracks: updateFixtureTrack(state.tracks, 'peer', (track) => {
                        if (foreignEdit === 'peer-clip') {
                            return {
                                ...track,
                                clips: [
                                    ClipDummy.create({
                                        id: 'foreign-clip',
                                        trackId: 'peer',
                                        startBeat: 0,
                                        endBeat: 4,
                                    }),
                                ],
                            };
                        }
                        return { ...track, name: 'Foreign Uncommitted' };
                    }),
                });
            });
            if (foreignTx.status === 'threw') {
                throw foreignTx.error;
            }

            gate.release(pcmBuffer());
            await pending;
            foreignTx.abort();
            flushAutomergeStorageWrites();

            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
            expect(rawTracks()).toEqual(before);
            expect(trackStore.value?.tracks).toEqual(before);
        }
    );

    it('rejects at commitMatches when a foreign open transaction stages a peer write after execute finishes', async () => {
        const handlers = getArrangementHandlers();
        const before = rawTracks();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            scope(() => handlers.bounceInPlace.execute(bounceAction, { actions: [bounceAction], actionIndex: 0 }))
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        const foreignTx = runWithAutomergeStorageTransaction(undefined, () => {
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({ ...track, name: 'Late Foreign' })),
            });
        });
        if (foreignTx.status === 'threw') {
            throw foreignTx.error;
        }

        expect(guard!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        expect(() => tx.commit()).toThrow();
        tx.abort();
        foreignTx.abort();
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
    });

    it('tracks owned vs foreign pending writes via hasOwnedPendingAutomergeStorageWrites', () => {
        expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);

        const initialState = trackStore.value!;
        trackStore.set({
            ...initialState,
            tracks: updateFixtureTrack(initialState.tracks, 'track-1', (track) => ({
                ...track,
                name: 'Untransacted Pending',
            })),
        });
        expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);
        flushAutomergeStorageWrites();
        expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);
            const state = trackStore.value!;
            trackStore.set({
                ...state,
                tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({ ...track, name: 'Tx1 Pending' })),
            });
            expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(true);
            expect(hasOwnedPendingAutomergeStorageWrites('other-doc')).toBe(false);
            expect(hasForeignPendingWritesForOwner('root', undefined)).toBe(true);
            expect(hasForeignPendingWritesForOwner('other-doc', undefined)).toBe(false);
            expect(hasForeignPendingWritesForOwner('other-doc', {})).toBe(false);
        });
        if (tx1.status === 'threw') {
            throw tx1.error;
        }
        expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);
        });
        if (tx2.status === 'threw') {
            throw tx2.error;
        }
        tx2.abort();
        tx1.abort();
        expect(hasOwnedPendingAutomergeStorageWrites('root')).toBe(false);
    });

    it('detects owned pending writes automatically without withinOpenTransaction when an open transaction renames track-1 before bounceInPlace', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        let capturedValidation: HandlerCommitValidation | undefined;
        let publishDeferred: (() => void) | undefined;
        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Owned Pre-Edit', expectedName: 'Source' },
        };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, { actions: [renameAction], actionIndex: 0 })
                );
                return scope(() =>
                    bounceInPlace('track-1', {
                        deferUndoEntry: (publish) => {
                            publishDeferred = publish;
                        },
                        onCommitValidation: (validation) => {
                            capturedValidation = validation;
                        },
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        await expect(tx.value).resolves.toBe(true);
        expect(capturedValidation).toBeDefined();
        tx.validateCommit(() => capturedValidation!.beforeCommit());
        tx.validateDocument(
            capturedValidation!.documentId,
            capturedValidation!.validateDocument,
            capturedValidation!.beforeMutation
        );
        tx.commit();
        publishDeferred?.();
        flushAutomergeStorageWrites();

        expect(rawTracks()[1]?.name).toBe('Owned Pre-Edit');
        expect(rawTracks()[1]?.clips[0]?.id).not.toBe('source');
    });

    it('commits bounceInPlace at actionIndex > 0 inside an open transaction after renaming track-1 and supports Undo/Redo', async () => {
        const handlers = getArrangementHandlers();
        const rendered = pcmBuffer();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(rendered);

        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Renamed Source', expectedName: 'Source' },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after[1]?.name).toBe('Renamed Source');
        expect(after[1]?.clips[0]?.id).not.toBe('source');
        expect(after[1]?.gain).toBe(1);
        expect(cache).toHaveBeenCalledTimes(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()[1]?.clips[0]?.id).toBe('source');
        expect(rawTracks()[1]?.name).toBe('Renamed Source');

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });

    it('commits bounceToNewTrack at actionIndex > 0 inside an open transaction after renaming track-1 and supports Undo/Redo', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Renamed Source', expectedName: 'Source' },
        };
        const bounceAction = { type: 'bounceToNewTrack' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceToNewTrack.execute(bounceAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after).toHaveLength(3);
        expect(after[1]?.name).toBe('Renamed Source');
        expect(after[1]?.muted).toBe(false);
        expect(after[1]?.clips[0]?.muted).toBe(true);
        expect(after[2]?.name).toBe('Renamed Source (bounce)');

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toHaveLength(2);
        expect(rawTracks()[1]?.name).toBe('Renamed Source');
        expect(rawTracks()[1]?.clips[0]?.muted).toBe(false);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(after);
    });

    it('enforces beforeCommit, beforeMutation, and validateDocument on open-transaction commitValidation', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        const controller = new AbortController();

        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Renamed Source', expectedName: 'Source' },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 1,
                        signal: controller.signal,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        mutateCrdtDoc<RawRoot>({
            id: 'root',
            changeFn: (doc) => {
                const target = doc.tracks?.tracks.find((candidate) => candidate.id === 'track-1');
                if (target?.clips[0]) {
                    target.clips[0].audioOffsetSeconds = 11;
                }
            },
        });
        const mutatedDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(guard!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        expect(guard!.beforeMutation?.(mutatedDoc)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        expect(guard!.validateDocument(mutatedDoc)).toBeNull();

        controller.abort();
        expect(guard!.validateDocument(mutatedDoc)).toBe(BOUNCE_SOURCE_CHANGED_REASON);

        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        expect(() => tx.commit()).toThrow();
        tx.abort();
    });

    it('rejects open-transaction validateDocument when project root switches while AbortSignal stays unaborted', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        const controller = new AbortController();

        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Renamed Source', expectedName: 'Source' },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 1,
                        signal: controller.signal,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        const doc = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(guard!.validateDocument(doc)).toBeNull();
        switchToOtherProject();
        expect(controller.signal.aborted).toBe(false);
        expect(guard!.validateDocument(doc)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        tx.abort();
    });

    it('commits bounceInPlace at actionIndex 0 of a 2-action open transaction followed by renameTrack on track-1', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const followUpRename = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Post-Bounce Name', expectedName: 'Source' },
        };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                const bounceResult = await scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [bounceAction, followUpRename],
                        actionIndex: 0,
                    })
                );
                await scope(() =>
                    handlers.renameTrack.execute(followUpRename, {
                        actions: [bounceAction, followUpRename],
                        actionIndex: 1,
                    })
                );
                return bounceResult;
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after[1]?.name).toBe('Post-Bounce Name');
        expect(after[1]?.clips[0]?.id).not.toBe('source');
    });

    it('commits consolidateAllTracks at actionIndex > 0 across two eligible tracks after setTrackGain', async () => {
        const handlers = getArrangementHandlers();
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
            })),
        });
        flushAutomergeStorageWrites();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer()).mockResolvedValueOnce(pcmBuffer());

        const setGainAction = {
            type: 'setTrackGain' as const,
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.8 },
        };
        const consolidateAction = { type: 'consolidateAllTracks' as const, payload: undefined };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.setTrackGain.execute(setGainAction, {
                        actions: [setGainAction, consolidateAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.consolidateAllTracks.execute(consolidateAction, {
                        actions: [setGainAction, consolidateAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const renderedTrack = vi.mocked(renderTrackOffline).mock.calls[1]?.[0];
        expect(renderedTrack?.gain).toBe(0.8);

        const after = rawTracks();
        expect(after[0]?.clips[0]?.id).not.toBe('peer-clip');
        expect(after[1]?.clips[0]?.id).not.toBe('source');
        expect(after[1]?.gain).toBe(1);
    });

    it('still refuses bounceInPlace at actionIndex > 0 when an external CRDT edit mutates the source during render', async () => {
        const handlers = getArrangementHandlers();
        const gate = gateRender();

        const setGainAction = {
            type: 'setTrackGain' as const,
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.8 },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.setTrackGain.execute(setGainAction, {
                        actions: [setGainAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [setGainAction, bounceAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        await gate.entered;

        mutateCrdtDoc<RawRoot>({
            id: 'root',
            changeFn: (doc) => {
                const target = doc.tracks?.tracks.find((candidate) => candidate.id === 'track-1');
                if (target?.clips[0]) {
                    target.clips[0].audioOffsetSeconds = 7;
                }
            },
        });
        gate.release(pcmBuffer());
        const execution = await tx.value;
        tx.abort();

        expect(execution).toEqual({ status: 'no-write' });
        expect(cache).not.toHaveBeenCalled();
        expect(rawTracks()[1]?.clips[0]?.id).toBe('source');
        expect(rawTracks()[1]?.clips[0]?.audioOffsetSeconds).toBe(7);
    });

    it('keeps bounce actions singleton-restricted in executeAppActionBatch', async () => {
        const result = await executeAppActionBatch([
            { type: 'setTrackGain', payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.8 } },
            { type: 'bounceInPlace', payload: { trackId: 'track-1' } },
        ]);
        expect(result.status).toBe('rejected');
    });

    it('commits consolidateAllTracks with take-lane retirement in CRDT root and restores/re-retires via Undo/Redo', async () => {
        const seededLanes = [
            {
                id: 'lane-track-1',
                trackId: 'track-1',
                takes: [
                    { id: 'take-source', clipId: 'source', name: 'Take 1', startBeat: 0, endBeat: 4, selected: true },
                ],
                activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-source' }],
            },
        ];
        takeLaneStore.set({ lanes: seededLanes });
        flushAutomergeStorageWrites();
        const beforeTracks = rawTracks();

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        await executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        flushAutomergeStorageWrites();

        const afterTracks = rawTracks();
        expect(afterTracks[1]?.clips[0]?.id).not.toBe('source');
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes).toEqual([]);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(beforeTracks);
        expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
        expect(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes).toEqual(seededLanes);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(afterTracks);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes).toEqual([]);
    });

    it('commits mixer state on consolidateAllTracks and restores/re-applies it in stores and CRDT root via Undo/Redo (#9013)', async () => {
        const currentTracks = trackStore.value!;
        trackStore.set({
            ...currentTracks,
            tracks: updateFixtureTrack(currentTracks.tracks, 'track-1', (track) => ({
                ...track,
                gain: 0.6,
                pan: -25,
            })),
        });
        const gainLane = {
            ...createAutomationLane('track-1', 'gain', 'Gain'),
            points: [{ beat: 0, value: 0.4, curve: 'linear' as const, tension: 0 }],
        };
        const panLane = {
            ...createAutomationLane('track-1', 'pan', 'Pan'),
            points: [{ beat: 0, value: -15, curve: 'linear' as const, tension: 0 }],
        };
        const deviceLane = {
            ...createAutomationLane('track-1', 'drive', 'Drive'),
            points: [{ beat: 0, value: 0.7, curve: 'linear' as const, tension: 0 }],
        };
        const peerGainLane = {
            ...createAutomationLane('peer', 'gain', 'Peer Gain'),
            points: [{ beat: 0, value: 0.8, curve: 'linear' as const, tension: 0 }],
        };
        const seededLanes = [gainLane, panLane, deviceLane, peerGainLane];
        const survivingLanes = [deviceLane, peerGainLane];
        automationStore.set({ lanes: seededLanes });
        flushAutomergeStorageWrites();

        const beforeTracks = rawTracks();
        const rawAutomationLanes = () =>
            structuredClone(getCrdtDoc<{ automation?: { lanes: unknown[] } }>('root')?.automation?.lanes ?? []);

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        await executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        flushAutomergeStorageWrites();

        const afterTracks = rawTracks();
        expect(afterTracks[1]?.clips[0]?.id).not.toBe('source');
        expect(afterTracks[1]?.gain).toBe(1);
        expect(afterTracks[1]?.pan).toBe(0);
        expect(trackStore.value?.tracks[1]?.gain).toBe(1);
        expect(trackStore.value?.tracks[1]?.pan).toBe(0);
        expect(automationStore.value?.lanes).toEqual(survivingLanes);
        expect(rawAutomationLanes()).toEqual(survivingLanes);

        await undo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(beforeTracks);
        expect(trackStore.value?.tracks[1]?.gain).toBe(0.6);
        expect(trackStore.value?.tracks[1]?.pan).toBe(-25);
        expect(trackStore.value?.tracks[1]?.clips).toEqual(beforeTracks[1]?.clips);
        const sortLanesById = <T extends { id: string }>(lanes: readonly T[]): T[] =>
            [...lanes].sort((left, right) => left.id.localeCompare(right.id));
        const expectedAllLanes = sortLanesById(seededLanes);
        expect(sortLanesById(automationStore.value?.lanes ?? [])).toEqual(expectedAllLanes);
        expect(sortLanesById(rawAutomationLanes() as Array<{ id: string }>)).toEqual(expectedAllLanes);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(afterTracks);
        expect(trackStore.value?.tracks[1]?.gain).toBe(1);
        expect(trackStore.value?.tracks[1]?.pan).toBe(0);
        expect(automationStore.value?.lanes).toEqual(survivingLanes);
        expect(rawAutomationLanes()).toEqual(survivingLanes);
    });

    it('preserves unseen orphan comp region via takeLaneCrdtEntityIdentity when consolidateAllTracks retires one take', async () => {
        mutateCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>({
            id: 'root',
            changeFn: (doc) => {
                doc.takeLanes = {
                    lanes: [
                        {
                            id: 'lane-track-1',
                            trackId: 'track-1',
                            takes: [
                                {
                                    id: 'take-source',
                                    clipId: 'source',
                                    name: 'Take 1',
                                    startBeat: 0,
                                    endBeat: 2,
                                    selected: true,
                                },
                                {
                                    id: 'take-alt',
                                    clipId: 'hidden-alt-clip',
                                    name: 'Take Alt',
                                    startBeat: 2,
                                    endBeat: 4,
                                    selected: false,
                                },
                            ],
                            activeCompRegions: [
                                { startBeat: 0, endBeat: 2, takeId: 'take-source' },
                                { startBeat: 2, endBeat: 4, takeId: 'take-alt' },
                                { startBeat: 4, endBeat: 6, takeId: 'take-missing' },
                            ],
                        },
                    ],
                };
            },
        });
        takeLaneStore.hydrate();
        expect(takeLaneStore.value?.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 2, takeId: 'take-source' },
            { startBeat: 2, endBeat: 4, takeId: 'take-alt' },
        ]);

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        await executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        flushAutomergeStorageWrites();

        const rawLanes = getCrdtDoc<{ takeLanes?: { lanes: Array<{ activeCompRegions: unknown[] }> } }>('root')
            ?.takeLanes?.lanes;
        expect(rawLanes?.[0]?.activeCompRegions).toEqual([
            { startBeat: 2, endBeat: 4, takeId: 'take-alt' },
            { startBeat: 4, endBeat: 6, takeId: 'take-missing' },
        ]);
    });

    it('rejects open-transaction commit when source audioBufferCache entry changes between execute and commit', async () => {
        const handlers = getArrangementHandlers();
        const before = rawTracks();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const renameAction = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Renamed Source', expectedName: 'Source' },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                await scope(() =>
                    handlers.renameTrack.execute(renameAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 0,
                    })
                );
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [renameAction, bounceAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        const currentDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(guard!.beforeCommit()).toBeNull();
        expect(guard!.beforeMutation?.(currentDoc)).toBeNull();

        cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });

        expect(guard!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        expect(guard!.beforeMutation?.(currentDoc)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        expect(() => tx.commit()).toThrow(BOUNCE_SOURCE_CHANGED_REASON);
        tx.abort();
        flushAutomergeStorageWrites();

        expect(rawTracks()).toEqual(before);
    });

    it.each(['bounceInPlace', 'bounceToNewTrack'] as const)(
        'returns conflicted verification outcome from singleton executeAppActionBatch on late source conflict for %s',
        async (type) => {
            const gate = gateRender();
            const pending = executeAppActionBatch([{ type, payload: { trackId: 'track-1' } }]);
            await gate.entered;
            publicationFault = 'late-source';
            gate.release(pcmBuffer());

            const result = await pending;
            expect(result).toMatchObject({
                status: 'conflicted',
                failureKind: 'verification',
            });
            expect(publicationFaultCalls).toBe(1);
            expect(cache).not.toHaveBeenCalled();
            expect(undoStore.value?.past).toHaveLength(0);
        }
    );

    it('rejects a divergent post-mutation document in validateDocument', () => {
        const source = captureBounceTrackSource({ trackId: 'track-1', includeSends: false });
        expect(source).not.toBeNull();

        const replacementClip = ClipDummy.create({
            id: 'bounced-clip-expected',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'expected-buffer',
        });
        const replacementTracks = updateFixtureTrack(structuredClone(trackStore.value!.tracks), 'track-1', (track) => ({
            ...track,
            clips: [replacementClip],
            devices: [],
            gain: 1,
            pan: 0,
        }));
        const validation = source!.commitValidation({
            replacementTracks,
            addedClipIds: [replacementClip.id],
        });
        expect(validation).toBeDefined();

        const root = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const matchingDoc = { ...root, tracks: { tracks: replacementTracks } };
        const divergentDoc = {
            ...root,
            tracks: {
                tracks: updateFixtureTrack(structuredClone(replacementTracks), 'track-1', (track) => ({
                    ...track,
                    gain: 0.25,
                })),
            },
        };

        expect(validation!.validateDocument(matchingDoc)).toBeNull();
        expect(validation!.validateDocument(divergentDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)).toBe(true);

        expect(validation!.beforeCommit()).toBeNull();
        expect(validation!.beforeMutation?.(root)).toBeNull();
        cacheAudioBuffer({ bufferId: 'buffer-1', buffer: pcmBuffer(384000) });
        expect(validation!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        expect(validation!.beforeMutation?.(root)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
    });

    it('commits open-transaction bounceInPlace after Action 0 stages a new device on peer not yet in CRDT root', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const addPeerDeviceAction = {
            type: 'addDevice' as const,
            payload: { trackId: 'peer', deviceType: 'eq' as const },
        };
        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                scope(() => {
                    const state = trackStore.value!;
                    trackStore.set({
                        ...state,
                        tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                            ...track,
                            devices: [
                                { id: 'staged-eq', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} },
                            ],
                        })),
                    });
                });
                return scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [addPeerDeviceAction, bounceAction],
                        actionIndex: 1,
                    })
                );
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();
        const preCommitDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(guard!.beforeCommit()).toBeNull();
        expect(guard!.beforeMutation?.(preCommitDoc)).toBeNull();

        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after[0]?.devices.map((device) => device.id)).toEqual(['staged-eq']);
        expect(after[1]?.clips[0]?.id).not.toBe('source');
    });

    it('notifies and skips remaining tracks when a sibling eligible track changes during track 1 render in consolidateAllTracks', async () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'peer', (track) => ({
                ...track,
                clips: [ClipDummy.create({ id: 'peer-clip', trackId: 'peer', startBeat: 0, endBeat: 4 })],
            })),
        });
        flushAutomergeStorageWrites();

        const firstGate = gateRender();
        const pending = executeAppAction({ type: 'consolidateAllTracks', payload: undefined });
        await firstGate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
        });
        flushAutomergeStorageWrites();
        const expected = rawTracks();

        firstGate.release(pcmBuffer());
        await pending;
        flushAutomergeStorageWrites();

        expect(renderTrackOffline).toHaveBeenCalledTimes(1);
        expect(notifications).toContainEqual({
            message: BOUNCE_SOURCE_CHANGED_MESSAGE,
            level: 'warning',
        });
        expect(cache).not.toHaveBeenCalled();
        expect(rawTracks()).toEqual(expected);
        expect(rawTracks()[0]?.clips[0]?.id).toBe('peer-clip');
        expect(rawTracks()[1]?.gain).toBe(0.25);
    });

    it('commits open-transaction bounceInPlace at actionIndex 0 when Action 1 stages a modulationStore write', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const bounceAction = { type: 'bounceInPlace' as const, payload: { trackId: 'track-1' } };
        const followUpModulation = {
            type: 'addModulator' as const,
            payload: {
                modulatorId: 'mod-post-bounce',
                modulator: {
                    name: 'Post-Bounce LFO',
                    trackId: 'track-1',
                    kind: 'lfo' as const,
                    config: {
                        kind: 'lfo' as const,
                        waveform: 'sine' as const,
                        rate: 2,
                        sync: false,
                        phase: 0,
                        depth: 0.5,
                    },
                    mappings: [
                        {
                            targetTrackId: 'track-1',
                            targetDeviceId: 'dev-1',
                            targetParamId: 'gain',
                            amount: 0.5,
                        },
                    ],
                    enabled: true,
                },
            },
        };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                const bounceResult = await scope(() =>
                    handlers.bounceInPlace.execute(bounceAction, {
                        actions: [bounceAction, followUpModulation],
                        actionIndex: 0,
                    })
                );
                scope(() => {
                    modulationStore.set({
                        modulators: [
                            {
                                id: 'mod-post-bounce',
                                name: 'Post-Bounce LFO',
                                trackId: 'track-1',
                                kind: 'lfo',
                                config: { kind: 'lfo', waveform: 'sine', rate: 2, sync: false, phase: 0, depth: 0.5 },
                                mappings: [
                                    {
                                        targetTrackId: 'track-1',
                                        targetDeviceId: 'dev-1',
                                        targetParamId: 'gain',
                                        amount: 0.5,
                                    },
                                ],
                                enabled: true,
                            },
                        ],
                    });
                });
                return bounceResult;
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        const preCommitDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(guard!.beforeCommit()).toBeNull();
        expect(guard!.beforeMutation?.(preCommitDoc)).toBeNull();

        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const afterDoc = getCrdtDoc<RawRoot>('root');
        expect(rawTracks()[1]?.clips[0]?.id).not.toBe('source');
        expect(afterDoc?.modulation?.modulators).toHaveLength(1);
    });

    it('rejects commit validation when non-CRDT runtime scheduleGrainMs changes after capture', () => {
        const source = captureBounceTrackSource({ trackId: 'track-1', includeSends: false });
        expect(source).not.toBeNull();

        const replacementClip = ClipDummy.create({
            id: 'bounced-clip-grain',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'expected-buffer',
        });
        const replacementTracks = updateFixtureTrack(structuredClone(trackStore.value!.tracks), 'track-1', (track) => ({
            ...track,
            clips: [replacementClip],
            devices: [],
            gain: 1,
            pan: 0,
        }));
        const validation = source!.commitValidation({
            replacementTracks,
            addedClipIds: [replacementClip.id],
        });
        expect(validation).toBeDefined();

        const rootBefore = getCrdtDoc<Record<string, unknown>>('root')!;
        expect(validation!.beforeCommit()).toBeNull();
        expect(validation!.beforeMutation?.(rootBefore)).toBeNull();

        transportStore.set({ ...transportStore.value!, scheduleGrainMs: 25 });
        flushAutomergeStorageWrites();

        const rootAfter = getCrdtDoc<RawRoot>('root')!;
        expect(rootAfter.transport?.scheduleGrainMs).toBeUndefined();
        expect(validation!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        expect(validation!.beforeMutation?.(rootAfter as Record<string, unknown>)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
    });

    it('rejects a divergent full-track field on an addedTrackIds bounced track in validateDocument', () => {
        const source = captureBounceTrackSource({ trackId: 'track-1', includeSends: false });
        expect(source).not.toBeNull();

        const bouncedClip = ClipDummy.create({
            id: 'bounced-new-track-clip',
            trackId: 'bounced-track-1',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'expected-buffer',
        });
        const bouncedTrack: Track = {
            ...createTrack({ id: 'bounced-track-1', name: 'Source (Bounced)', kind: 'audio' }),
            clips: [bouncedClip],
            gain: 1,
            pan: 0,
        };
        const replacementTracks = [...structuredClone(trackStore.value!.tracks), bouncedTrack];
        const validation = source!.commitValidation({
            replacementTracks,
            addedTrackIds: [bouncedTrack.id],
            addedClipIds: [bouncedClip.id],
        });
        expect(validation).toBeDefined();

        const root = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const matchingDoc = { ...root, tracks: { tracks: replacementTracks } };
        const divergentDoc = {
            ...root,
            tracks: {
                tracks: updateFixtureTrack(structuredClone(replacementTracks), bouncedTrack.id, (track) => ({
                    ...track,
                    gain: 0.25,
                    name: 'Tampered Bounced Track',
                })),
            },
        };

        expect(validation!.validateDocument(matchingDoc)).toBeNull();
        expect(validation!.validateDocument(divergentDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)).toBe(true);
    });

    it('refuses held bounceTrack when a pad-output host child track changes gain during render', async () => {
        const state = trackStore.value!;
        const padChild = {
            ...createTrack({ id: 'pad-child-1', name: 'Kick Pad', kind: 'audio' }),
            parentId: 'track-1',
            gain: 0.8,
        };
        trackStore.set({
            ...state,
            tracks: [
                ...updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    devices: [
                        { id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                    ],
                })),
                padChild,
            ],
        });
        flushAutomergeStorageWrites();

        const gate = gateRender();
        const pending = bounceTrack('track-1', BOUNCE_REPLACE);
        await gate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'pad-child-1', expectedGain: 0.8, gain: 0.2 },
        });
        flushAutomergeStorageWrites();
        const expected = rawTracks();
        const undoBefore = undoStore.value?.past.length ?? 0;

        gate.release(pcmBuffer());
        const didWrite = await pending;
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(false);
        expect(rawTracks()).toEqual(expected);
        expect(trackStore.value?.tracks).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toHaveLength(undoBefore);
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('suppresses render onWarning and rejection notifications after replaceCrdtDoc with same projectStore.createdAt and unaborted signal', async () => {
        const controller = new AbortController();
        const createdAtBefore = projectStore.value?.createdAt;
        const arrangementBefore = arrangementStore.value?.activeArrangementId;
        let capturedOnWarning: ((message: string) => void) | undefined;
        let rejectRender: ((error: Error) => void) | undefined;
        let markEntered: (() => void) | undefined;
        const entered = new Promise<void>((resolve) => {
            markEntered = resolve;
        });

        vi.mocked(renderTrackOffline).mockImplementationOnce((_track, _start, _end, options) => {
            capturedOnWarning = options?.onWarning;
            markEntered?.();
            return new Promise<AudioBuffer>((_resolve, reject) => {
                rejectRender = reject;
            });
        });

        const pending = bounceTrack('track-1', { ...BOUNCE_REPLACE, signal: controller.signal });
        await entered;

        const doc = getCrdtDoc('root');
        expect(doc).toBeDefined();
        replaceCrdtDoc({ id: 'root', doc: clone(doc!) });

        expect(controller.signal.aborted).toBe(false);
        expect(projectStore.value?.createdAt).toBe(createdAtBefore);
        expect(arrangementStore.value?.activeArrangementId).toBe(arrangementBefore);

        capturedOnWarning?.('Stale root warning');
        rejectRender?.(new Error('Stale root render error'));

        const didWrite = await pending;
        expect(didWrite).toBe(false);
        expect(notifications).toEqual([]);
        expect(cache).not.toHaveBeenCalled();
    });

    it('skips deferTrackWrite and warns when the bounce source changes mid-render', async () => {
        const gate = gateRender();
        const deferTrackWrite = vi.fn();
        const pending = bounceTrack('track-1', { ...BOUNCE_REPLACE, deferTrackWrite });
        await gate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
        });
        flushAutomergeStorageWrites();

        gate.release(pcmBuffer());
        const didWrite = await pending;

        expect(didWrite).toBe(false);
        expect(deferTrackWrite).not.toHaveBeenCalled();
        expect(cache).not.toHaveBeenCalled();
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('notifies source-changed warning rather than silent-bake error when a silent render returns after a mid-render source edit', async () => {
        let resolveRender: ((buffer: AudioBuffer) => void) | undefined;
        let markEntered: (() => void) | undefined;
        const entered = new Promise<void>((resolve) => {
            markEntered = resolve;
        });

        vi.mocked(renderTrackOffline).mockImplementationOnce((_track, _start, _end, options) => {
            options?.onScheduled?.({
                scheduledNotes: 1,
                scheduledBuffers: [],
                withheldDeviceTypes: [],
            });
            markEntered?.();
            return new Promise<AudioBuffer>((resolve) => {
                resolveRender = resolve;
            });
        });

        const pending = bounceTrack('track-1', BOUNCE_REPLACE);
        await entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'track-1', expectedGain: 0.5, gain: 0.25 },
        });
        flushAutomergeStorageWrites();

        resolveRender?.(MockAudioBuffer.create(2, 48000, 48000));
        const didWrite = await pending;

        expect(didWrite).toBe(false);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('refuses held bounceTrack via expectedLiveSource when no CRDT root exists and live trackStore mutates mid-render', async () => {
        removeCrdtDoc('root');
        const gate = gateRender();
        const pending = bounceTrack('track-1', BOUNCE_REPLACE);
        await gate.entered;

        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({ ...track, gain: 0.25 })),
        });

        gate.release(pcmBuffer());
        const didWrite = await pending;

        expect(didWrite).toBe(false);
        expect(cache).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[1]?.clips[0]?.id).toBe('source');
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('refuses held bounceTrack with includeSends when a send-return bus gain changes mid-render', async () => {
        const state = trackStore.value!;
        const returnBus = {
            ...createTrack({ id: 'bus-return', name: 'Reverb Return', kind: 'bus' }),
            gain: 0.8,
        };
        trackStore.set({
            ...state,
            tracks: [
                ...updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    sends: [{ busId: 'bus-return', level: 0.5, preFader: false }],
                })),
                returnBus,
            ],
        });
        flushAutomergeStorageWrites();

        const gate = gateRender();
        const pending = bounceTrack('track-1', { ...BOUNCE_REPLACE, includeSends: true });
        await gate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'bus-return', expectedGain: 0.8, gain: 0.2 },
        });
        flushAutomergeStorageWrites();
        const expected = rawTracks();

        gate.release(pcmBuffer());
        const didWrite = await pending;
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(false);
        expect(rawTracks()).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('refuses held bounceTrack when a sidechain source peer track gain changes mid-render', async () => {
        sidechainStore.set({
            routes: [
                {
                    id: 'sc-peer-to-track-1',
                    sourceTrackId: 'peer',
                    targetTrackId: 'track-1',
                    targetDeviceId: 'dev-1',
                    targetParameterId: 'sidechain',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        flushAutomergeStorageWrites();

        const peerGainBefore = trackStore.value!.tracks[0]!.gain;
        const gate = gateRender();
        const pending = bounceTrack('track-1', BOUNCE_REPLACE);
        await gate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'peer', expectedGain: peerGainBefore, gain: 0.25 },
        });
        flushAutomergeStorageWrites();
        const expected = rawTracks();

        gate.release(pcmBuffer());
        const didWrite = await pending;
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(false);
        expect(rawTracks()).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it.each([false, true] as const)(
        'enforces signal abort and rootIdentity in commitValidation.beforeMutation (withinOpenTransaction=%s)',
        (withinOpenTransaction) => {
            const rootBefore = getCrdtDoc<Record<string, unknown>>('root')!;
            const replacementClip = ClipDummy.create({
                id: 'bounced-before-mutation-clip',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 4,
                audioBufferId: 'expected-buffer',
            });
            const replacementTracks = updateFixtureTrack(structuredClone(trackStore.value!.tracks), 'track-1', (t) => ({
                ...t,
                clips: [replacementClip],
                devices: [],
                gain: 1,
                pan: 0,
            }));

            const rootController = new AbortController();
            const rootSource = captureBounceTrackSource({
                trackId: 'track-1',
                includeSends: false,
                signal: rootController.signal,
                withinOpenTransaction,
            });
            expect(rootSource).not.toBeNull();
            const rootValidation = rootSource!.commitValidation({
                replacementTracks,
                addedClipIds: [replacementClip.id],
            });
            expect(rootValidation?.beforeMutation?.(rootBefore)).toBeNull();

            replaceCrdtDoc({ id: 'root', doc: clone(rootBefore) });
            expect(rootController.signal.aborted).toBe(false);
            expect(rootValidation?.beforeMutation?.(rootBefore)).toBe(BOUNCE_SOURCE_CHANGED_REASON);

            const abortController = new AbortController();
            const abortSource = captureBounceTrackSource({
                trackId: 'track-1',
                includeSends: false,
                signal: abortController.signal,
                withinOpenTransaction,
            });
            expect(abortSource).not.toBeNull();
            const currentRoot = getCrdtDoc<Record<string, unknown>>('root')!;
            const abortValidation = abortSource!.commitValidation({
                replacementTracks,
                addedClipIds: [replacementClip.id],
            });
            expect(abortValidation?.beforeMutation?.(currentRoot)).toBeNull();

            abortController.abort();
            expect(abortValidation?.beforeMutation?.(currentRoot)).toBe(BOUNCE_SOURCE_CHANGED_REASON);
        }
    );

    it.each(['project-created-at', 'active-arrangement'] as const)(
        'suppresses render onWarning and rejection notifications when %s changes mid-render without replaceCrdtDoc',
        async (kind) => {
            const controller = new AbortController();
            let capturedOnWarning: ((message: string) => void) | undefined;
            let rejectRender: ((error: Error) => void) | undefined;
            let markEntered: (() => void) | undefined;
            const entered = new Promise<void>((resolve) => {
                markEntered = resolve;
            });

            vi.mocked(renderTrackOffline).mockImplementationOnce((_track, _start, _end, options) => {
                capturedOnWarning = options?.onWarning;
                markEntered?.();
                return new Promise<AudioBuffer>((_resolve, reject) => {
                    rejectRender = reject;
                });
            });

            const pending = bounceTrack('track-1', { ...BOUNCE_REPLACE, signal: controller.signal });
            await entered;

            if (kind === 'project-created-at') {
                projectStore.set({ ...projectStore.value!, createdAt: projectStore.value!.createdAt + 1 });
            } else {
                arrangementStore.set({
                    ...arrangementStore.value!,
                    activeArrangementId: 'arrangement-switched',
                });
            }

            expect(controller.signal.aborted).toBe(false);
            capturedOnWarning?.('Stale project warning');
            rejectRender?.(new Error('Stale project error'));

            const didWrite = await pending;
            expect(didWrite).toBe(false);
            expect(notifications).toEqual([]);
            expect(cache).not.toHaveBeenCalled();
        }
    );

    it('rejects a divergent gainEnvelope on an addedClipIds bounced clip in validateDocument', () => {
        const source = captureBounceTrackSource({ trackId: 'track-1', includeSends: false });
        expect(source).not.toBeNull();

        const replacementClip = ClipDummy.create({
            id: 'bounced-added-clip-envelope',
            trackId: 'track-1',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'expected-buffer',
        });
        const replacementTracks = updateFixtureTrack(structuredClone(trackStore.value!.tracks), 'track-1', (track) => ({
            ...track,
            clips: [replacementClip],
            devices: [],
            gain: 1,
            pan: 0,
        }));
        const validation = source!.commitValidation({
            replacementTracks,
            addedClipIds: [replacementClip.id],
        });
        expect(validation).toBeDefined();

        const root = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const matchingDoc = { ...root, tracks: { tracks: replacementTracks } };
        const divergentEnvelopeDoc = {
            ...matchingDoc,
            gainEnvelopes: {
                envelopes: {
                    [replacementClip.id]: {
                        clipId: replacementClip.id,
                        enabled: true,
                        points: [{ id: 'pt-added-clip', beatOffset: 1, gainDb: -6 }],
                    },
                },
            },
        };

        expect(validation!.validateDocument(matchingDoc)).toBeNull();
        expect(validation!.validateDocument(divergentEnvelopeDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)).toBe(
            true
        );
    });

    it('commits bounceToNewTrack at actionIndex 0 of a 2-action open transaction followed by renameTrack on track-1', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const bounceAction = { type: 'bounceToNewTrack' as const, payload: { trackId: 'track-1' } };
        const followUpRename = {
            type: 'renameTrack' as const,
            payload: { trackId: 'track-1', name: 'Post-Bounce Name', expectedName: 'Source' },
        };
        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            (async () => {
                const bounceResult = await scope(() =>
                    handlers.bounceToNewTrack.execute(bounceAction, {
                        actions: [bounceAction, followUpRename],
                        actionIndex: 0,
                    })
                );
                await scope(() =>
                    handlers.renameTrack.execute(followUpRename, {
                        actions: [bounceAction, followUpRename],
                        actionIndex: 1,
                    })
                );
                return bounceResult;
            })()
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const after = rawTracks();
        expect(after).toHaveLength(3);
        expect(after[1]?.name).toBe('Post-Bounce Name');
        expect(after[1]?.muted).toBe(false);
        expect(after[1]?.clips[0]?.muted).toBe(true);
        expect(after[2]?.id).not.toBe('track-1');
    });

    it('threads addedTrackIds through bounceTrack onCommitValidation to reject tampered newly inserted track fields', async () => {
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        let capturedValidation: HandlerCommitValidation | undefined;

        const didWrite = await bounceTrack('track-1', {
            ...BOUNCE_NEW_TRACK,
            onCommitValidation: (validation) => {
                capturedValidation = validation;
            },
        });
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(true);
        expect(capturedValidation).toBeDefined();

        const postDoc = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const postTracks = rawTracks();
        const insertedTrack = postTracks.find((track) => track.id !== 'peer' && track.id !== 'track-1');
        expect(insertedTrack).toBeDefined();

        const divergentDoc = {
            ...postDoc,
            tracks: {
                tracks: updateFixtureTrack(structuredClone(postTracks), insertedTrack!.id, (track) => ({
                    ...track,
                    gain: 0.25,
                    name: 'Tampered Inserted Track',
                })),
            },
        };

        expect(capturedValidation!.validateDocument(postDoc)).toBeNull();
        expect(capturedValidation!.validateDocument(divergentDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)).toBe(
            true
        );
    });

    it('threads addedClipIds through bounceTrack onCommitValidation to reject divergent gainEnvelopes on bounced clip', async () => {
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        let capturedValidation: HandlerCommitValidation | undefined;

        const didWrite = await bounceTrack('track-1', {
            ...BOUNCE_REPLACE,
            onCommitValidation: (validation) => {
                capturedValidation = validation;
            },
        });
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(true);
        expect(capturedValidation).toBeDefined();

        const postDoc = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const bouncedClipId = rawTracks()[1]?.clips[0]?.id;
        expect(bouncedClipId).toBeDefined();
        expect(bouncedClipId).not.toBe('source');

        const divergentEnvelopeDoc = {
            ...postDoc,
            gainEnvelopes: {
                envelopes: {
                    [bouncedClipId!]: {
                        clipId: bouncedClipId!,
                        enabled: true,
                        points: [{ id: 'pt-bounced-clip', beatOffset: 1, gainDb: -6 }],
                    },
                },
            },
        };

        expect(capturedValidation!.validateDocument(postDoc)).toBeNull();
        expect(
            capturedValidation!.validateDocument(divergentEnvelopeDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)
        ).toBe(true);
    });

    it('threads addedClipIds through handleConsolidateAllTracks commitValidation to reject divergent gainEnvelopes on consolidated clip', async () => {
        const handlers = getArrangementHandlers();
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        const consolidateAction = { type: 'consolidateAllTracks' as const, payload: undefined };

        const tx = runWithAutomergeStorageTransaction(undefined, (scope) =>
            scope(() =>
                handlers.consolidateAllTracks.execute(consolidateAction, {
                    actions: [consolidateAction],
                    actionIndex: 0,
                })
            )
        );
        if (tx.status === 'threw') {
            throw tx.error;
        }
        const execution = await tx.value;
        expect(execution?.status).toBe('written');
        const guard = execution?.commitValidation;
        expect(guard).toBeDefined();

        tx.validateCommit(() => guard!.beforeCommit());
        tx.validateDocument(guard!.documentId, guard!.validateDocument, guard!.beforeMutation);
        tx.commit();
        await execution?.afterCommit?.();
        flushAutomergeStorageWrites();

        const postDoc = structuredClone(getCrdtDoc<Record<string, unknown>>('root')!);
        const consolidatedClipId = rawTracks()[1]?.clips[0]?.id;
        expect(consolidatedClipId).toBeDefined();
        expect(consolidatedClipId).not.toBe('source');

        const divergentEnvelopeDoc = {
            ...postDoc,
            gainEnvelopes: {
                envelopes: {
                    [consolidatedClipId!]: {
                        clipId: consolidatedClipId!,
                        enabled: true,
                        points: [{ id: 'pt-consolidated-clip', beatOffset: 1, gainDb: -6 }],
                    },
                },
            },
        };

        expect(guard!.validateDocument(postDoc)).toBeNull();
        expect(guard!.validateDocument(divergentEnvelopeDoc)?.startsWith(BOUNCE_OUTPUT_MISMATCH_PREFIX)).toBe(true);
    });

    it('commits dry bounceTrack (includeSends false) even when a targeted send-return bus gain changes mid-render', async () => {
        const state = trackStore.value!;
        const returnBus = {
            ...createTrack({ id: 'bus-return', name: 'Reverb Return', kind: 'bus' }),
            gain: 0.8,
        };
        trackStore.set({
            ...state,
            tracks: [
                ...updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                    ...track,
                    sends: [{ busId: 'bus-return', level: 0.5, preFader: false }],
                })),
                returnBus,
            ],
        });
        flushAutomergeStorageWrites();

        const gate = gateRender();
        const pending = bounceTrack('track-1', { ...BOUNCE_REPLACE, includeSends: false });
        await gate.entered;

        await executeAppAction({
            type: 'setTrackGain',
            payload: { trackId: 'bus-return', expectedGain: 0.8, gain: 0.2 },
        });
        flushAutomergeStorageWrites();

        gate.release(pcmBuffer());
        const didWrite = await pending;
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(true);
        expect(rawTracks()[1]?.clips[0]?.id).not.toBe('source');
        expect(rawTracks()[2]?.gain).toBe(0.2);
        expect(notifications).toEqual([]);
    });

    it.each(['signal-abort', 'root-replace', 'project-created-at', 'active-arrangement'] as const)(
        'rejects commitValidation.beforeCommit when isCurrentProject fails via %s while CRDT content and runtime stay unchanged',
        (kind) => {
            const controller = new AbortController();
            const rootBefore = getCrdtDoc<Record<string, unknown>>('root')!;
            let txScope: (<Result>(callback: () => Result) => Result) | undefined;
            const tx = runWithAutomergeStorageTransaction(undefined, (scope) => {
                txScope = scope;
                return captureBounceTrackSource({
                    trackId: 'track-1',
                    includeSends: false,
                    signal: controller.signal,
                    transactionScope: scope,
                });
            });
            if (tx.status === 'threw') {
                throw tx.error;
            }
            try {
                const source = tx.value;
                expect(source).not.toBeNull();

                const replacementClip = ClipDummy.create({
                    id: 'bounced-before-commit-clip',
                    trackId: 'track-1',
                    startBeat: 0,
                    endBeat: 4,
                    audioBufferId: 'expected-buffer',
                });
                const replacementTracks = updateFixtureTrack(
                    structuredClone(trackStore.value!.tracks),
                    'track-1',
                    (track) => ({
                        ...track,
                        clips: [replacementClip],
                        devices: [],
                        gain: 1,
                        pan: 0,
                    })
                );
                const validation = source!.commitValidation({
                    replacementTracks,
                    addedClipIds: [replacementClip.id],
                });
                expect(validation).toBeDefined();
                expect(validation!.beforeCommit()).toBeNull();

                if (kind === 'signal-abort') {
                    controller.abort();
                } else if (kind === 'root-replace') {
                    replaceCrdtDoc({ id: 'root', doc: clone(rootBefore) });
                } else if (kind === 'project-created-at') {
                    txScope!(() => {
                        projectStore.set({ ...projectStore.value!, createdAt: projectStore.value!.createdAt + 1 });
                    });
                } else {
                    txScope!(() => {
                        arrangementStore.set({
                            ...arrangementStore.value!,
                            activeArrangementId: 'other-arrangement',
                        });
                    });
                }

                expect(validation!.beforeCommit()).toBe(BOUNCE_SOURCE_CHANGED_REASON);
            } finally {
                tx.abort();
            }
        }
    );

    it('returns null without flushing pending root writes when captureBounceTrackSource receives a pre-aborted AbortSignal', () => {
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: updateFixtureTrack(state.tracks, 'track-1', (track) => ({
                ...track,
                name: 'Unflushed Pre-Aborted',
            })),
        });
        expect(rawTracks()[1]?.name).toBe('Source');

        const controller = new AbortController();
        controller.abort();
        const source = captureBounceTrackSource({
            trackId: 'track-1',
            includeSends: false,
            signal: controller.signal,
        });

        expect(source).toBeNull();
        expect(rawTracks()[1]?.name).toBe('Source');
    });

    it('terminates capture on a cyclic linkedLaneId graph and refuses mid-render edits on the linked peer lane', async () => {
        const peerLaneBase = createAutomationLane('peer', 'gain', 'Peer Cyclic Gain');
        const targetLaneBase = createAutomationLane('track-1', 'gain', 'Target Cyclic Gain');
        const peerLane = {
            ...peerLaneBase,
            points: [{ beat: 0, value: 0.9, curve: 'linear' as const, tension: 0 }],
            linkedLaneId: targetLaneBase.id,
        };
        const targetLane = {
            ...targetLaneBase,
            linkedLaneId: peerLaneBase.id,
        };
        automationStore.set({ lanes: [peerLane, targetLane] });
        flushAutomergeStorageWrites();

        const gate = gateRender();
        const pending = bounceTrack('track-1', BOUNCE_REPLACE);
        await gate.entered;

        const updatedPeerLane = {
            ...peerLane,
            points: [{ beat: 0, value: 0.2, curve: 'linear' as const, tension: 0 }],
        };
        automationStore.set({ lanes: [updatedPeerLane, targetLane] });
        flushAutomergeStorageWrites();
        const expected = rawTracks();

        gate.release(pcmBuffer());
        const didWrite = await pending;
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(false);
        expect(rawTracks()).toEqual(expected);
        expect(cache).not.toHaveBeenCalled();
        expect(notifications).toEqual([{ message: BOUNCE_SOURCE_CHANGED_MESSAGE, level: 'warning' }]);
    });

    it('retires comped takes on bounceInPlace so the bounced clip resolves cleanly and restores/re-retires via Undo/Redo (#9042)', async () => {
        const rawTakeLanes = () =>
            structuredClone(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes ?? []);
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
                        endBeat: 4,
                        selected: false,
                        sourceOffsetBeats: 0,
                    },
                    {
                        id: 'take-2',
                        clipId: 'source',
                        name: 'Take 2',
                        startBeat: 0,
                        endBeat: 4,
                        selected: true,
                        sourceOffsetBeats: 1,
                    },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 2, takeId: 'take-1' },
                    { startBeat: 2, endBeat: 4, takeId: 'take-2' },
                ],
            },
        ];
        takeLaneStore.set({ lanes: seededLanes });
        flushAutomergeStorageWrites();

        const beforeTracks = rawTracks();
        const beforeResolved = resolveClipsWithComping('track-1', beforeTracks[1]!.clips);
        expect(
            beforeResolved.map((clip) => ({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                audioOffsetBeats: clip.audioOffsetBeats,
            }))
        ).toEqual([
            { startBeat: 0, endBeat: 2, audioOffsetBeats: 2 },
            { startBeat: 2, endBeat: 4, audioOffsetBeats: 5 },
        ]);

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        await executeAppAction({ type: 'bounceInPlace', payload: { trackId: 'track-1' } });
        flushAutomergeStorageWrites();

        const afterTracks = rawTracks();
        expect(afterTracks[1]?.clips).toHaveLength(1);
        const bouncedClip = afterTracks[1]!.clips[0]!;
        expect(bouncedClip.id).not.toBe('source');

        const afterResolved = resolveClipsWithComping('track-1', afterTracks[1]!.clips);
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
                startBeat: bouncedClip.startBeat,
                endBeat: bouncedClip.endBeat,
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
        expect(resolveClipsWithComping('track-1', rawTracks()[1]!.clips)).toEqual(beforeResolved);

        await redo();
        flushAutomergeStorageWrites();
        expect(rawTracks()).toEqual(afterTracks);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(rawTakeLanes()).toEqual([]);
        expect(resolveClipsWithComping('track-1', rawTracks()[1]!.clips)).toEqual(afterResolved);
    });

    it('preserves source track take lane and comp regions on bounceToNewTrack (#9042)', async () => {
        const rawTakeLanes = () =>
            structuredClone(getCrdtDoc<{ takeLanes?: { lanes: unknown[] } }>('root')?.takeLanes?.lanes ?? []);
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
                        endBeat: 4,
                        selected: false,
                        sourceOffsetBeats: 0,
                    },
                    {
                        id: 'take-2',
                        clipId: 'source',
                        name: 'Take 2',
                        startBeat: 0,
                        endBeat: 4,
                        selected: true,
                        sourceOffsetBeats: 1,
                    },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 2, takeId: 'take-1' },
                    { startBeat: 2, endBeat: 4, takeId: 'take-2' },
                ],
            },
        ];
        takeLaneStore.set({ lanes: seededLanes });
        flushAutomergeStorageWrites();

        const beforeResolved = resolveClipsWithComping('track-1', rawTracks()[1]!.clips);

        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());
        await executeAppAction({ type: 'bounceToNewTrack', payload: { trackId: 'track-1' } });
        flushAutomergeStorageWrites();

        expect(rawTracks()).toHaveLength(3);
        expect(takeLaneStore.value?.lanes).toEqual(seededLanes);
        expect(rawTakeLanes()).toEqual(seededLanes);
        expect(resolveClipsWithComping('track-1', rawTracks()[1]!.clips)).toEqual(
            beforeResolved.map((clip) => ({ ...clip, muted: true }))
        );
    });

    it('clones track-level gain automation onto the new track on new-track bounce with includeAutomation=false and passes CRDT commitValidation (#9015)', async () => {
        const rawAutomationLanes = () =>
            structuredClone(
                getCrdtDoc<{ automation?: { lanes: Array<{ id: string; trackId: string; parameterId: string }> } }>(
                    'root'
                )?.automation?.lanes ?? []
            );
        const gainLane = createAutomationLane('track-1', 'gain', 'Gain');
        gainLane.points = [{ beat: 0, value: 0.4, curve: 'linear', tension: 0 }];
        automationStore.set({ lanes: [gainLane] });
        flushAutomergeStorageWrites();

        let capturedValidation: HandlerCommitValidation | undefined;
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const didWrite = await bounceTrack('track-1', {
            ...BOUNCE_NEW_TRACK,
            includeAutomation: false,
            onCommitValidation: (validation) => {
                capturedValidation = validation;
            },
        });
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(true);
        const tracks = rawTracks();
        expect(tracks).toHaveLength(3);
        const newTrack = tracks[2]!;
        expect(newTrack.gain).toBe(0.5);
        expect(newTrack.pan).toBe(-20);

        const storeLanes = automationStore.value?.lanes ?? [];
        const clonedStoreLanes = storeLanes.filter((lane) => lane.trackId === newTrack.id);
        expect(clonedStoreLanes).toHaveLength(1);
        expect(clonedStoreLanes[0]?.parameterId).toBe('gain');
        expect(clonedStoreLanes[0]?.id).not.toBe(gainLane.id);
        expect(clonedStoreLanes[0]?.points).toEqual(gainLane.points);

        const crdtLanes = rawAutomationLanes();
        expect(crdtLanes.filter((lane) => lane.trackId === 'track-1')).toHaveLength(1);
        expect(crdtLanes.filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);

        expect(capturedValidation).toBeDefined();
        const rootDoc = getCrdtDoc('root');
        expect(rootDoc).toBeDefined();
        expect(capturedValidation!.validateDocument(rootDoc!)).toBeNull();

        await undo();
        flushAutomergeStorageWrites();
        expect(automationStore.value?.lanes.filter((lane) => lane.trackId === newTrack.id)).toEqual([]);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === newTrack.id)).toEqual([]);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === 'track-1')).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();
        expect(automationStore.value?.lanes.filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);
    });

    it('keeps fader/pan/sends live and clones track-level gain automation on new-track bounce with an unbaked pre-fader send (#9015)', async () => {
        const rawAutomationLanes = () =>
            structuredClone(
                getCrdtDoc<{ automation?: { lanes: Array<{ id: string; trackId: string; parameterId: string }> } }>(
                    'root'
                )?.automation?.lanes ?? []
            );
        const sends = [{ busId: 'return-bus', level: 0.75, preFader: true }];
        const currentState = trackStore.value!;
        trackStore.set({
            ...currentState,
            tracks: currentState.tracks.map((track) => (track.id === 'track-1' ? { ...track, sends } : track)),
        });
        const gainLane = createAutomationLane('track-1', 'gain', 'Gain');
        gainLane.points = [{ beat: 0, value: 0.4, curve: 'linear', tension: 0 }];
        automationStore.set({ lanes: [gainLane] });
        flushAutomergeStorageWrites();

        let capturedValidation: HandlerCommitValidation | undefined;
        vi.mocked(renderTrackOffline).mockResolvedValueOnce(pcmBuffer());

        const didWrite = await bounceTrack('track-1', {
            ...BOUNCE_NEW_TRACK,
            includeSends: false,
            includeAutomation: true,
            onCommitValidation: (validation) => {
                capturedValidation = validation;
            },
        });
        flushAutomergeStorageWrites();

        expect(didWrite).toBe(true);
        const tracks = rawTracks();
        expect(tracks).toHaveLength(3);
        const newTrack = tracks[2]!;
        expect(newTrack.gain).toBe(0.5);
        expect(newTrack.pan).toBe(-20);
        expect(newTrack.sends).toEqual(sends);

        const storeLanes = automationStore.value?.lanes ?? [];
        const clonedStoreLanes = storeLanes.filter((lane) => lane.trackId === newTrack.id);
        expect(clonedStoreLanes).toHaveLength(1);
        expect(clonedStoreLanes[0]?.parameterId).toBe('gain');
        expect(clonedStoreLanes[0]?.id).not.toBe(gainLane.id);
        expect(clonedStoreLanes[0]?.points).toEqual(gainLane.points);

        const crdtLanes = rawAutomationLanes();
        expect(crdtLanes.filter((lane) => lane.trackId === 'track-1')).toHaveLength(1);
        expect(crdtLanes.filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);

        expect(capturedValidation).toBeDefined();
        const rootDoc = getCrdtDoc('root');
        expect(rootDoc).toBeDefined();
        expect(capturedValidation!.validateDocument(rootDoc!)).toBeNull();

        await undo();
        flushAutomergeStorageWrites();
        expect(automationStore.value?.lanes.filter((lane) => lane.trackId === newTrack.id)).toEqual([]);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === newTrack.id)).toEqual([]);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === 'track-1')).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();
        expect(automationStore.value?.lanes.filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);
        expect(rawAutomationLanes().filter((lane) => lane.trackId === newTrack.id)).toHaveLength(1);
    });
});
