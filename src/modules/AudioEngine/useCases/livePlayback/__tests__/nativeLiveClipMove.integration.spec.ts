import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { gainEnvelopeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { recordingStartStore, transportStore } from '#/modules/Transport/stores';

const mocks = vi.hoisted(() => ({
    setEngineTransportMaps: vi.fn(),
    readBuffer: vi.fn(),
    warn: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: mocks.warn, info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../repositories/engineTransport/setEngineTransportMaps', () => ({
    setEngineTransportMaps: mocks.setEngineTransportMaps,
}));
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: vi.fn(),
}));
vi.mock('../rearmNativeLiveMidiWriterInPlace', () => ({
    rearmNativeLiveMidiWriterInPlace: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: { get: mocks.readBuffer, readRuntimeMaterialPublication: () => 1 },
}));

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../../models/EngineTransportPosition';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type NativeGraphTransport,
    type NativeTimelineLifecycleRequest,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { armNativeLiveAutomationWriter } from '../armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { prepareNativeSessionStart } from '../prepareNativeSessionStart';
import { updateNativeLiveGraphSessionTransportMaps } from '../updateNativeLiveGraphSessionTransportMaps';

const SAMPLE_RATE = 48_000;
/** Beats 4 to 8 at 120 BPM. */
const LOOP: EngineLoopRegion = { enabled: true, startSeconds: 2, endSeconds: 4 };

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

function createTrack(id: string, clips: Track['clips']): Track {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function audioClip(
    trackId: string,
    startBeat: number,
    endBeat: number,
    id = `${trackId}-clip`
): Track['clips'][number] {
    return {
        id,
        trackId,
        name: 'clip',
        startBeat,
        endBeat,
        type: 'audio',
        audioBufferId: 'take',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
    };
}

function mapsWith(loopRegion: EngineLoopRegion | null): EngineTransportMaps {
    return { tempo: [{ startSeconds: 0, beatsPerMinute: 120 }], timeSignature: [], loopRegion };
}

const applied: AudioGraphCommandBatch[] = [];

function installSession(): void {
    const backend: AudioGraphBackend = {
        backendId: 'native/live',
        apply: (batch) => {
            applied.push(batch);
            return Promise.resolve(APPLIED);
        },
        dispose: () => undefined,
    };
    nativeLiveGraphSession.backend = backend;
}

beforeEach(() => {
    applied.length = 0;
    mocks.warn.mockClear();
    mocks.notifyUser.mockClear();
    gainEnvelopeStore.set({ envelopes: {} });
    mocks.readBuffer.mockReturnValue({ duration: 10, length: 480_000, sampleRate: SAMPLE_RATE, numberOfChannels: 2 });
    offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => ({
        startSamples: startPpq * 0.5 * sampleRate,
        endSamples: endPpq * 0.5 * sampleRate,
        durationSamples: (endPpq - startPpq) * 0.5 * sampleRate,
        startSeconds: startPpq * 0.5,
        endSeconds: endPpq * 0.5,
        durationSeconds: (endPpq - startPpq) * 0.5,
    });
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
});

afterEach(() => {
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

function setupLiveClipMove(): () => void {
    fillCommandRegisteredPorts();
    resetCrdtProjectAuthority('native clip move integration');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    const source = createTrack('source', [audioClip('source', 0, 4, 'moving')]);
    const target = createTrack('target', [audioClip('target', 8, 12, 'other')]);
    trackStore.set({ tracks: [source, target], selectedTrackId: source.id, ghostClips: [] });
    installSession();
    nativeLiveGraphSession.clipProgrammeSource = {
        stripTracks: [source, target],
        sampleRate: SAMPLE_RATE,
        scheduledStripIds: new Set(['source', 'target']),
        installedClipCounts: new Map([
            ['source', 1],
            ['target', 1],
        ]),
        flatTempoBpm: 120,
        capacityExcludedClipIds: new Set(),
    };
    nativeLiveGraphSession.loopRegion = { enabled: true, startSeconds: 0, endSeconds: 20 };
    nativeLiveGraphSession.loopEnabled = true;
    nativeLiveGraphSession.rolling = true;
    nativeLiveGraphSession.audibleCarrier = true;
    nativeLiveGraphSession.programmeCarrier = true;
    nativeLiveGraphSession.carriedStripIds = new Set(['source', 'target']);
    const transportBefore = transportStore.value;
    if (!transportBefore) {
        throw new Error('Expected transport state');
    }
    transportStore.set({ ...transportBefore, isPlaying: true });
    armNativeLiveAutomationWriter({
        stripTracks: [source, target],
        sampleRate: SAMPLE_RATE,
        programmeEndSeconds: 20,
        positionSeconds: 0,
        provenAfterBatch: null,
    });
    return () => {
        disarmNativeLiveAutomationWriter();
        transportStore.set(transportBefore);
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.auditionOutputSuppressed = false;
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        removeCrdtDoc('root');
    };
}

function seedTrimmedAnchoredClip(physical = false): void {
    const state = trackStore.value;
    const source = nativeLiveGraphSession.clipProgrammeSource;
    if (!state || !source) {
        throw new Error('Expected live clip fixture');
    }
    const clip = {
        ...audioClip('source', 2, 6, 'moving'),
        loopEnabled: true,
        loopLength: 4,
        loopOriginBeat: 0,
    };
    if (physical) {
        Object.assign(clip, {
            audioOffsetSeconds: 0.25,
            audioUnwrappedOffsetSeconds: 0.5,
            audioLoopStartSeconds: 0.1,
            audioLoopPassEntrySeconds: 0.25,
            audioLoopPassOriginBeat: 1,
        });
    }
    const tracks = state.tracks.map((track) => (track.id === 'source' ? { ...track, clips: [clip] } : track));
    trackStore.set({ ...state, tracks });
    nativeLiveGraphSession.clipProgrammeSource = { ...source, stripTracks: tracks };
}

describe('committed audio clip moves during native play', () => {
    it('defers a move when a loop re-enable restamped the trimmed anchor', async () => {
        const cleanup = setupLiveClipMove();
        try {
            seedTrimmedAnchoredClip();
            const installed = nativeLiveGraphSession.clipProgrammeSource;
            const installedClip = installed?.stripTracks[0]?.clips[0];
            if (!installedClip) {
                throw new Error('Expected installed legacy clip');
            }
            expect(installedClip.loopOriginBeat).toBe(0);
            expect(Object.hasOwn(installedClip, 'audioLoopPassOriginBeat')).toBe(false);
            await executeAppActionBatch([{ type: 'setClipLoop', payload: { clipId: 'moving', enabled: false } }], {
                source: 'manual',
            });
            await executeAppActionBatch([{ type: 'setClipLoop', payload: { clipId: 'moving', enabled: true } }], {
                source: 'manual',
            });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(trackStore.value?.tracks[1]?.clips.find((clip) => clip.id === 'moving')).toMatchObject({
                startBeat: 4,
                loopOriginBeat: 4,
            });
            const committed = getCrdtDoc<{ tracks?: { tracks: Track[] } }>('root')?.tracks?.tracks[1]?.clips.find(
                (clip) => clip.id === 'moving'
            );
            expect(committed).toMatchObject({ startBeat: 4, loopOriginBeat: 4 });
            if (!committed) {
                throw new Error('Expected committed legacy clip');
            }
            expect(Object.hasOwn(committed, 'audioLoopPassOriginBeat')).toBe(false);
            expect(applied).toEqual([]);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(installed);
            expect(mocks.notifyUser).toHaveBeenCalledOnce();
        } finally {
            cleanup();
        }
    });

    it('keeps both anchored phases through a supported move and undo', async () => {
        const cleanup = setupLiveClipMove();
        try {
            seedTrimmedAnchoredClip(true);
            expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
                loopOriginBeat: 0,
                audioLoopPassOriginBeat: 1,
                audioOffsetSeconds: 0.25,
            });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            const moved = applied[0]?.commands.find(
                (command) =>
                    command.kind === 'schedule-clip' &&
                    command.playback.trackId === 'target' &&
                    command.playback.startTime === 2
            );
            if (!moved || moved.kind !== 'schedule-clip') {
                throw new Error('Expected moved playback');
            }
            expect(
                nativeLiveGraphSession.clipProgrammeSource?.stripTracks[1]?.clips.find((clip) => clip.id === 'moving')
            ).toMatchObject({ startBeat: 4, loopOriginBeat: 2, audioLoopPassOriginBeat: 3 });
            applied.length = 0;
            await undo();
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            const restored = applied[0]?.commands.find(
                (command) =>
                    command.kind === 'schedule-clip' &&
                    command.playback.trackId === 'source' &&
                    command.playback.startTime === 1
            );
            expect(restored).toMatchObject({
                kind: 'schedule-clip',
                playback: {
                    sourceOffsetSeconds: moved.playback.sourceOffsetSeconds,
                    durationSeconds: moved.playback.durationSeconds,
                },
            });
            expect(
                nativeLiveGraphSession.clipProgrammeSource?.stripTracks[0]?.clips.find((clip) => clip.id === 'moving')
            ).toMatchObject({ startBeat: 2, loopOriginBeat: 0, audioLoopPassOriginBeat: 1 });
        } finally {
            cleanup();
        }
    });

    it('accepts a genuine fractional anchored move', async () => {
        const cleanup = setupLiveClipMove();
        try {
            seedTrimmedAnchoredClip(true);
            const state = trackStore.value;
            const source = nativeLiveGraphSession.clipProgrammeSource;
            if (!state || !source) {
                throw new Error('Expected live clip fixture');
            }
            const tracks = state.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => {
                    if (clip.id === 'moving') {
                        return {
                            ...clip,
                            startBeat: 2.1,
                            endBeat: 6.1,
                            loopOriginBeat: 0.1,
                            audioLoopPassOriginBeat: 1.1,
                        };
                    }
                    return clip;
                }),
            }));
            trackStore.set({ ...state, tracks });
            nativeLiveGraphSession.clipProgrammeSource = { ...source, stripTracks: tracks };
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4.3 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            const moved = nativeLiveGraphSession.clipProgrammeSource.stripTracks[1]?.clips.find(
                (clip) => clip.id === 'moving'
            );
            expect(moved?.loopOriginBeat).toBeCloseTo(2.3);
            expect(moved?.audioLoopPassOriginBeat).toBeCloseTo(3.3);
        } finally {
            cleanup();
        }
    });

    it('defers when a legacy anchorless loop is re-enabled before a move', async () => {
        const cleanup = setupLiveClipMove();
        try {
            const state = trackStore.value;
            const installed = nativeLiveGraphSession.clipProgrammeSource;
            if (!state || !installed) {
                throw new Error('Expected live clip fixture');
            }
            const clip = { ...audioClip('source', 0.1, 4.1, 'moving'), loopEnabled: true, loopLength: 4 };
            const tracks = state.tracks.map((track) => (track.id === 'source' ? { ...track, clips: [clip] } : track));
            trackStore.set({ ...state, tracks });
            nativeLiveGraphSession.clipProgrammeSource = { ...installed, stripTracks: tracks };
            const held = nativeLiveGraphSession.clipProgrammeSource;
            await executeAppActionBatch([{ type: 'setClipLoop', payload: { clipId: 'moving', enabled: false } }], {
                source: 'manual',
            });
            await executeAppActionBatch([{ type: 'setClipLoop', payload: { clipId: 'moving', enabled: true } }], {
                source: 'manual',
            });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 0.3 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(applied).toEqual([]);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(held);
            expect(mocks.notifyUser).toHaveBeenCalledOnce();
        } finally {
            cleanup();
        }
    });

    it.each(['normal', 'recording', 'stop', 'start', 'source', 'tempo', 'project'] as const)(
        'handles %s during real native material preparation',
        async (condition) => {
            let releasePreparation: () => void = () => undefined;
            let markPrepared: () => void = () => undefined;
            const held = new Promise<void>((resolve) => {
                releasePreparation = resolve;
            });
            const prepared = new Promise<void>((resolve) => {
                markPrepared = resolve;
            });
            const applyGraphCommands = vi.fn<NativeGraphTransport['applyGraphCommands']>(async () => APPLIED);
            const unexpected = () => Promise.reject(new Error('Unexpected native operation'));
            const base = withNativeTimelineMaterialTransport({
                applyGraphCommands,
                registerTimelineSample: async () => undefined,
                beginLevainBank: unexpected,
                registerLevainSample: unexpected,
                commitLevainBank: unexpected,
                releaseLevainBank: unexpected,
                renderGraphOffline: unexpected,
                mapGraphBatch: unexpected,
            });
            const nativeLifecycle = base.timelineSampleLifecycle;
            if (!nativeLifecycle) {
                throw new Error('Expected native timeline lifecycle');
            }
            const cleanup = setupLiveClipMove();
            const lifecycle = vi.fn(async (request: NativeTimelineLifecycleRequest) => {
                const result = await nativeLifecycle(request);
                if (request.action === 'prepare') {
                    markPrepared();
                    await held;
                }
                return result;
            });
            const pcm = new Float32Array(480_000);
            mocks.readBuffer.mockReturnValue({
                duration: 10,
                length: pcm.length,
                sampleRate: SAMPLE_RATE,
                numberOfChannels: 2,
                getChannelData: () => pcm,
                copyFromChannel: (destination: Float32Array, _channel: number, start = 0) =>
                    destination.set(pcm.subarray(start, start + destination.length)),
            });
            registerDeviceEnginePorts();
            configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
            const recordingBefore = recordingStartStore.value;
            const startsBefore = nativeLiveGraphSession.startsPending;
            const owner = nativeTimelineMaterialLeases.captureOwner();
            const session = prepareNativeSessionStart({
                session: { positionSeconds: 0, sampleRate: SAMPLE_RATE },
                transport: { ...base, timelineSampleLifecycle: lifecycle },
                defaultMonitor: 'audible',
                materialOwner: owner,
            });
            if (session.outcome !== 'prepared') {
                throw new Error('Expected a prepared session');
            }
            nativeLiveGraphSession.backend = session.backend;
            const applySpy = vi.spyOn(session.backend, 'apply');
            try {
                const installed = nativeLiveGraphSession.clipProgrammeSource;
                expect(
                    await executeAppActionBatch(
                        [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                        { source: 'manual', requireCompensation: true }
                    )
                ).toMatchObject({ status: 'committed' });
                await prepared;
                if (condition === 'recording') {
                    recordingStartStore.set(true);
                } else if (condition === 'stop') {
                    nativeLiveGraphSession.rolling = false;
                } else if (condition === 'start') {
                    nativeLiveGraphSession.startsPending += 1;
                } else if (condition === 'project') {
                    resetCrdtProjectAuthority('replace project during native preparation');
                } else if (condition === 'tempo' && transportStore.value) {
                    transportStore.set({ ...transportStore.value, tempo: 130 });
                } else if (condition === 'source' && installed) {
                    nativeLiveGraphSession.clipProgrammeSource = { ...installed, flatTempoBpm: null };
                }
                const retained = nativeLiveGraphSession.clipProgrammeSource;
                releasePreparation();
                await nativeLiveGraphSession.pending;
                const ordinary = condition === 'normal';
                expect(applyGraphCommands).toHaveBeenCalledTimes(ordinary ? 1 : 0);
                expect(await applySpy.mock.results[0]?.value).toMatchObject({
                    application: ordinary ? 'applied' : 'not-applied',
                });
                expect(lifecycle.mock.calls.filter(([request]) => request.action === 'release')).toHaveLength(
                    ordinary ? 0 : 1
                );
                expect(nativeLiveGraphSession.clipProgrammeSource === retained).toBe(!ordinary);
                expect(mocks.notifyUser).toHaveBeenCalledTimes(
                    condition === 'recording' || condition === 'source' || condition === 'tempo' ? 1 : 0
                );
                expect(
                    Object.hasOwn(applyGraphCommands.mock.calls[0]?.[0].batch ?? {}, 'nativeLiveClipMoveAdmission')
                ).toBe(false);
            } finally {
                releasePreparation();
                recordingStartStore.set(recordingBefore);
                nativeLiveGraphSession.startsPending = startsBefore;
                session.backend.dispose();
                await nativeTimelineMaterialLeases.retire(owner);
                cleanup();
            }
        }
    );

    it('defers a move and its undo while recording without changing the installed programme', async () => {
        const cleanup = setupLiveClipMove();
        try {
            const installed = nativeLiveGraphSession.clipProgrammeSource;
            const transport = transportStore.value;
            if (!transport) {
                throw new Error('Expected transport state');
            }
            transportStore.set({ ...transport, isRecording: true });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            await undo();
            await nativeLiveGraphSession.pending;
            expect(trackStore.value?.tracks[0]?.clips[0]?.id).toBe('moving');
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(installed);
            expect(applied).toEqual([]);
            expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        } finally {
            cleanup();
        }
    });

    it('defers a move to a Web-carried strip without importing unrelated committed clips', async () => {
        const cleanup = setupLiveClipMove();
        try {
            const installed = nativeLiveGraphSession.clipProgrammeSource;
            nativeLiveGraphSession.carriedStripIds = new Set(['source']);
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected track state');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => {
                    if (track.id === 'target') {
                        return { ...track, clips: [...track.clips, audioClip('target', 12, 16, 'unrelated')] };
                    }
                    return track;
                }),
            });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(installed);
            expect(installed?.stripTracks[1]?.clips.map((clip) => clip.id)).toEqual(['other']);
            expect(applied).toEqual([]);
            expect(mocks.notifyUser).toHaveBeenCalledOnce();
        } finally {
            cleanup();
        }
    });

    it('defers a move when the installed source exceeds the rolling mutation bound', async () => {
        const cleanup = setupLiveClipMove();
        try {
            const source = nativeLiveGraphSession.clipProgrammeSource;
            const state = trackStore.value;
            if (!source || !state) {
                throw new Error('Expected installed programme');
            }
            const clips = [
                audioClip('source', 0, 4, 'moving'),
                ...Array.from({ length: 128 }, (_, index) =>
                    audioClip('source', 16 + index * 4, 20 + index * 4, `extra-${String(index)}`)
                ),
            ];
            const tracks = state.tracks.map((track) => (track.id === 'source' ? { ...track, clips } : track));
            trackStore.set({ ...state, tracks });
            nativeLiveGraphSession.clipProgrammeSource = {
                ...source,
                stripTracks: tracks,
                installedClipCounts: new Map([
                    ['source', 129],
                    ['target', 1],
                ]),
            };
            const installed = nativeLiveGraphSession.clipProgrammeSource;
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(installed);
            expect(applied).toEqual([]);
            expect(mocks.notifyUser).toHaveBeenCalledOnce();
        } finally {
            cleanup();
        }
    });

    it('replaces impacted clips on move, undo and redo', async () => {
        const cleanup = setupLiveClipMove();
        function expectBatch(expected: Array<{ trackId: string; startTime: number }>) {
            expect(applied).toHaveLength(1);
            const commands = applied[0]!.commands;
            const cleared = commands.filter((command) => command.kind === 'clear-clips');
            expect(cleared.map((command) => command.trackId).sort()).toEqual(['source', 'target']);
            expect(commands.every((c) => c.kind === 'clear-clips' || c.kind === 'schedule-clip')).toBe(true);
            const scheduled = commands.filter((c) => c.kind === 'schedule-clip');
            expect(scheduled.map((c) => ({ trackId: c.playback.trackId, startTime: c.playback.startTime }))).toEqual(
                expect.arrayContaining(expected)
            );
            expect(scheduled).toHaveLength(expected.length);
            applied.length = 0;
        }
        try {
            nativeLiveGraphSession.audibleCarrier = false;
            nativeLiveGraphSession.auditionOutputSuppressed = true;
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 4 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            nativeLiveGraphSession.audibleCarrier = true;
            nativeLiveGraphSession.auditionOutputSuppressed = false;
            expect(trackStore.value?.tracks[1]?.clips.map((clip) => clip.id)).toEqual(['other', 'moving']);
            expectBatch([
                { trackId: 'target', startTime: 4 },
                { trackId: 'target', startTime: 2 },
            ]);
            await undo();
            await nativeLiveGraphSession.pending;
            expectBatch([
                { trackId: 'source', startTime: 0 },
                { trackId: 'target', startTime: 4 },
            ]);
            await redo();
            await nativeLiveGraphSession.pending;
            expectBatch([
                { trackId: 'target', startTime: 4 },
                { trackId: 'target', startTime: 2 },
            ]);
            await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
            expect(applied).toHaveLength(1);
            expect(applied[0]!.commands[0]).toEqual({ kind: 'set-transport-maps', maps: mapsWith(LOOP) });
            expect(
                applied[0]!.commands
                    .filter((c) => c.kind === 'schedule-clip')
                    .every((c) => c.playback.trackId === 'target')
            ).toBe(true);
            applied.length = 0;
            await undo();
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            expect(
                applied[0]!.commands.some((c) => c.kind === 'schedule-clip' && c.playback.trackId === 'source')
            ).toBe(true);
            applied.length = 0;
            let rejectNext = true;
            nativeLiveGraphSession.backend = {
                backendId: 'native/live',
                apply: (batch) => {
                    applied.push(batch);
                    if (rejectNext) {
                        return Promise.resolve({
                            acceptance: 'rejected',
                            application: 'not-applied',
                            reason: 'test refusal',
                        });
                    }
                    return Promise.resolve(APPLIED);
                },
                dispose: () => undefined,
            };
            const baseline = nativeLiveGraphSession.clipProgrammeSource;
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 5 } }],
                { source: 'manual', requireCompensation: true }
            );
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(baseline);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Stop and play again to refresh native playback for this clip edit.',
                'warning'
            );
            applied.length = 0;
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'other', trackId: 'target', startBeat: 10 } }],
                { source: 'manual', requireCompensation: true }
            );
            await nativeLiveGraphSession.pending;
            expect(mocks.notifyUser).toHaveBeenCalledTimes(2);
            applied.length = 0;
            rejectNext = false;
            const barrier = Promise.withResolvers<void>();
            nativeLiveGraphSession.pending = barrier.promise;
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 6 } }],
                { source: 'manual', requireCompensation: true }
            );
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 7 } }],
                { source: 'manual', requireCompensation: true }
            );
            barrier.resolve();
            await nativeLiveGraphSession.pending;
            expect(applied).toHaveLength(1);
            expect(
                nativeLiveGraphSession.clipProgrammeSource?.stripTracks
                    .find((track) => track.id === 'target')
                    ?.clips.find((clip) => clip.id === 'moving')?.startBeat
            ).toBe(7);
            applied.length = 0;
            rejectNext = true;
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 8 } }],
                { source: 'manual', requireCompensation: true }
            );
            await nativeLiveGraphSession.pending;
            expect(mocks.notifyUser).toHaveBeenCalledTimes(3);
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'other', trackId: 'target', startBeat: 11 } }],
                { source: 'manual', requireCompensation: true }
            );
            await nativeLiveGraphSession.pending;
            expect(mocks.notifyUser).toHaveBeenCalledTimes(3);
            rejectNext = false;
            applied.length = 0;
            const beforeTempoMove = nativeLiveGraphSession.clipProgrammeSource;
            const currentTransport = transportStore.value;
            if (!currentTransport) {
                throw new Error('Expected transport state');
            }
            transportStore.set({ ...currentTransport, tempo: 130 });
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 9 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            await nativeLiveGraphSession.pending;
            expect(applied).toEqual([]);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(beforeTempoMove);

            transportStore.set({ ...currentTransport, tempo: 120 });
            const delayedMaps = Promise.withResolvers<AudioGraphApplyResult>();
            let mapCallCount = 0;
            nativeLiveGraphSession.backend = {
                backendId: 'native/live',
                apply: (batch) => {
                    applied.push(batch);
                    if (batch.commands.every((command) => command.kind === 'set-transport-maps')) {
                        mapCallCount += 1;
                        if (mapCallCount === 1) {
                            return delayedMaps.promise;
                        }
                        return Promise.resolve({
                            acceptance: 'rejected',
                            application: 'not-applied',
                            reason: 'test refusal',
                        });
                    }
                    return Promise.resolve(APPLIED);
                },
                dispose: () => undefined,
            };
            const changedMaps = mapsWith(LOOP);
            changedMaps.tempo = [{ startSeconds: 0, beatsPerMinute: 130 }];
            const changedMapWrite = updateNativeLiveGraphSessionTransportMaps({ transportMaps: changedMaps });
            await Promise.resolve();
            expect(
                await executeAppActionBatch(
                    [{ type: 'moveClip', payload: { clipId: 'moving', trackId: 'target', startBeat: 10 } }],
                    { source: 'manual', requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            const revertedMapWrite = updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
            delayedMaps.resolve({ ...APPLIED, loopEnabled: true, admittedBatch: 3 });
            await changedMapWrite;
            await revertedMapWrite;
            await nativeLiveGraphSession.pending;
            expect(applied.map((batch) => batch.commands.map((command) => command.kind))).toEqual([
                ['set-transport-maps'],
                ['set-transport-maps'],
            ]);
            expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBeNull();
            clearUndoHistory();
            const left = audioClip('source', 0, 4, 'left');
            const middle = audioClip('source', 0, 4, 'middle');
            const right = audioClip('source', 0, 4, 'right');
            const orderedSource = createTrack('source', [left, middle, right]);
            const orderedTarget = createTrack('target', [audioClip('target', 8, 12, 'other')]);
            trackStore.set({ tracks: [orderedSource, orderedTarget], selectedTrackId: 'source', ghostClips: [] });
            nativeLiveGraphSession.clipProgrammeSource = {
                stripTracks: [orderedSource, orderedTarget],
                sampleRate: SAMPLE_RATE,
                scheduledStripIds: new Set(['source', 'target']),
                installedClipCounts: new Map([
                    ['source', 3],
                    ['target', 1],
                ]),
                flatTempoBpm: 120,
                capacityExcludedClipIds: new Set(),
            };
            await executeAppActionBatch(
                [{ type: 'moveClip', payload: { clipId: 'middle', trackId: 'target', startBeat: 4 } }],
                { source: 'manual', requireCompensation: true }
            );
            await nativeLiveGraphSession.pending;
            const changedState = trackStore.value;
            if (!changedState) {
                throw new Error('Expected track state');
            }
            trackStore.set({
                ...changedState,
                tracks: changedState.tracks.map((track) => {
                    if (track.id === 'source') {
                        return { ...track, clips: [...track.clips, audioClip('source', 0, 4, 'unrelated')] };
                    }
                    return track;
                }),
            });
            await undo();
            await nativeLiveGraphSession.pending;
            expect(
                nativeLiveGraphSession.clipProgrammeSource.stripTracks
                    .find((track) => track.id === 'source')
                    ?.clips.map((clip) => clip.id)
            ).toEqual(['left', 'middle', 'right']);
            for (const outcome of ['reconcile', 'unknown', 'throw'] as const) {
                const current = trackStore.value;
                if (!current) {
                    throw new Error('Expected track state');
                }
                const sessionTracks = current.tracks;
                nativeLiveGraphSession.clipProgrammeSource = {
                    stripTracks: sessionTracks,
                    sampleRate: SAMPLE_RATE,
                    scheduledStripIds: new Set(['source', 'target']),
                    installedClipCounts: new Map([
                        ['source', 4],
                        ['target', 1],
                    ]),
                    flatTempoBpm: 120,
                    capacityExcludedClipIds: new Set(),
                };
                nativeLiveGraphSession.loopRegion = LOOP;
                nativeLiveGraphSession.loopEnabled = true;
                applied.length = 0;
                nativeLiveGraphSession.backend = {
                    backendId: 'native/live',
                    dispose: () => undefined,
                    apply: (batch) => {
                        applied.push(batch);
                        if (batch.commands.every((command) => command.kind === 'set-transport-maps')) {
                            return Promise.resolve({ ...APPLIED, loopEnabled: true, admittedBatch: 3 });
                        }
                        if (outcome === 'throw') {
                            throw new Error('ambiguous transport');
                        }
                        if (outcome === 'unknown') {
                            return Promise.resolve({
                                acceptance: 'rejected',
                                application: 'not-applied',
                                reason: 'ambiguous',
                                admissionUnknown: true,
                            });
                        }
                        return Promise.resolve({
                            acceptance: 'accepted',
                            application: 'needs-reconcile',
                            reason: 'partial',
                            compensation: 'not-attempted',
                            runtimeRevision: 1,
                            reports: [],
                        });
                    },
                };
                const clip = sessionTracks[0]!.clips.find((item) => item.id === 'middle')!;
                await executeAppActionBatch(
                    [
                        {
                            type: 'moveClip',
                            payload: { clipId: 'middle', trackId: 'source', startBeat: clip.startBeat + 1 },
                        },
                    ],
                    { source: 'manual', requireCompensation: true }
                );
                await nativeLiveGraphSession.pending;
                expect(applied).toHaveLength(1);
                expect(nativeLiveGraphSession.clipProgrammeSource).toBeNull();
                await executeAppActionBatch(
                    [
                        {
                            type: 'moveClip',
                            payload: { clipId: 'middle', trackId: 'source', startBeat: clip.startBeat + 2 },
                        },
                    ],
                    { source: 'manual', requireCompensation: true }
                );
                await nativeLiveGraphSession.pending;
                await updateNativeLiveGraphSessionTransportMaps({
                    transportMaps: mapsWith({ ...LOOP, endSeconds: 5 }),
                });
                expect(applied).toHaveLength(2);
                expect(applied[1]?.commands.map((command) => command.kind)).toEqual(['set-transport-maps']);
            }
        } finally {
            cleanup();
        }
    });
});
