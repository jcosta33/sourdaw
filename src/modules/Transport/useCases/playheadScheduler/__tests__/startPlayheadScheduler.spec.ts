import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { logger } from '#/infra/logger/appLogger';
import { type Store } from '#/infra/store/types';
import { type Track, type Clip } from '#/modules/Arrangement/stores';
import {
    createTrack,
    type commitRecording,
    type startRecording,
    type stopRecording,
} from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink, type startAudioRecording } from '#/modules/AudioEngine/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

const nativeWire = vi.hoisted(() => ({
    fence: 0,
    position: 1.9,
    wraps: 0,
    apply: vi.fn<(_: unknown) => Promise<unknown>>(),
}));
const nativeRuntime = vi.hoisted(
    (): {
        audio: typeof import('#/modules/AudioEngine/useCases') | null;
        tracks: Store<{ tracks: unknown[] }> | null;
    } => ({
        audio: null,
        tracks: null,
    })
);
const invokeNative: SourdawDesktopBridge['invoke'] = async (command, args) => {
    if (command === 'apply_graph_commands') {
        return nativeWire.apply(args);
    }
    if (command === 'map_graph_batch') {
        return {};
    }
    if (command === 'engine_transport_position') {
        return {
            engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0',
            running: true,
            playing: true,
            positionSeconds: nativeWire.position,
            loopWraps: nativeWire.wraps,
            batchesApplied: nativeWire.fence,
        };
    }
    if (command === 'engine_transport_set_maps') {
        return {
            sampleRate: 48_000,
            tempoSegments: 1,
            timeSignatureSegments: 1,
            loopEnabled: false,
            admittedBatch: nativeWire.fence,
        };
    }
    if (command === 'timeline_sample_lifecycle') {
        const request = args?.[0];
        if (typeof request === 'object' && request !== null && 'action' in request) {
            if (request.action === 'open') {
                return { owner: 'scheduler-native-owner' };
            }
            if (request.action === 'prepare') {
                return { lease: 'scheduler-native-lease', missing: [] };
            }
            if (request.action === 'release') {
                return { released: true };
            }
            if (request.action === 'retire') {
                return { complete: true, remainingReaders: 0, pendingFence: false };
            }
        }
    }
    throw new Error(`Unexpected scheduler native command: ${command}`);
};

import { type SourceWithFade } from '../../../models/SourceWithFade';
import { secondsBetweenBeats } from '../../../models/TempoMap';
import { defaultTransportState } from '../../../models/TransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { applyAutomation } from '../../scheduling/applyAutomation/applyAutomation';
import { applyVcaGains } from '../../scheduling/applyAutomation/applyVcaGains';
import { holdNoteExpression } from '../../scheduling/holdNoteExpression';
import { resetMetronomeBeat } from '../../scheduling/resetMetronomeBeat';
import { scheduleAudioClips } from '../../scheduling/scheduleAudioClips';
import { scheduleMetronome } from '../../scheduling/scheduleMetronome';
import { scheduleMidiNotes } from '../../scheduling/scheduleMidiNotes';
import { takeHeldNoteExpression } from '../../scheduling/takeHeldNoteExpression';
import { panicYeastRuntime } from '../../transportControls/panicYeastRuntime';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { schedulerTimingDiagnostics } from '../schedulerTimingDiagnostics';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

registerDeviceEnginePorts();

type PunchTerminalResult =
    | { kind: 'completed'; buffer: { duration: number }; sampleZeroContextFrame: number; sampleRate: number }
    | { kind: 'failed'; reason: string };
type PunchTerminal = (result: PunchTerminalResult) => void;
type PunchCaptureClockRegistration = NonNullable<Parameters<typeof startAudioRecording>[3]>;

function completedPunchResult(
    sampleZeroContextFrame = 4800,
    sampleRate = 48000
): Extract<PunchTerminalResult, { kind: 'completed' }> {
    return { kind: 'completed', buffer: { duration: 1 }, sampleZeroContextFrame, sampleRate };
}

// Mutable store holders so each test can seed the transport + tempo-map
// without fighting vi.mock hoisting.
const transportStoreState: { value: typeof defaultTransportState | null } = { value: null };
const tempoMapStoreState: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
const trackStoreState = {
    get value(): { tracks: unknown[] } | null {
        return nativeRuntime.tracks?.value ?? null;
    },
    set value(value: { tracks: unknown[] } | null) {
        if (nativeRuntime.tracks === null) {
            throw new Error('The public track fixture did not initialize.');
        }
        nativeRuntime.tracks.set(value);
    },
};
const takeLaneStoreState: { value: { lanes: unknown[] } | null } = { value: { lanes: [] } };
// The clip ids `startRecording` marks active; the loop-wrap path resolves each
// armed track's take onto the clip actually recording the pass.
const activeRecordingRefState: { current: string[] } = { current: [] };
// currentTime holder so tests can advance the clock BETWEEN init and a tick
// without vi.mocked() overrides that don't reach the module's bound import.
const ctxTime = { now: 0 };
// Round-trip latency the punch path reads off the context to size the recorded
// clip's media lead-in. Zero by default so existing tests see no offset.
const ctxLatency = { base: 0, output: 0 };
// AudioEngine mock holder. The vi.mock factory wraps each export in a thin
// forwarder to these vi.fn instances; both the module-under-test and the test
// assertions read/write the SAME spies (the factory's arrow wrappers are stable
// identities, but the fns behind them are the ones we clear/inspect). This
// sidesteps the Vite/vi.mock binding split where vi.mocked(importedFn) reports
// a different spy than the one the module's destructured import calls.
const audioEngineMocks = {
    getAudioContext: vi.fn(() => ({
        get currentTime() {
            return ctxTime.now;
        },
        get baseLatency() {
            return ctxLatency.base;
        },
        get outputLatency() {
            return ctxLatency.output;
        },
    })),
    getCompensationDelay: vi.fn(() => 0),
    getMixLatencySeconds: vi.fn(() => 0),
    audioEngine: { setTransportInfo: vi.fn() },
    stopAllScheduled: vi.fn(),
    startAudioRecording:
        vi.fn<
            (
                trackId: string,
                terminal: PunchTerminal,
                inputId?: string | null,
                registerCaptureClock?: PunchCaptureClockRegistration
            ) => Promise<boolean>
        >(),
    stopAudioRecording: vi.fn(),
    cacheAudioBuffer: vi.fn(),
    refreshSidechainAlignment: vi.fn(),
    scheduleAdjustmentLayers: vi.fn(),
    // No native engine reading by default: the cursor follows the scheduler's
    // own integration unless a test says otherwise.
    readNativeEnginePlayheadSeconds: vi.fn((): number | null => null),
};

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: vi.fn<typeof import('#/modules/CrdtDocument/useCases').captureProjectRootIdentity>(
        () => 'root-identity'
    ),
}));
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    const { createStore } = await import('#/infra/store/createStore');
    const tracks = createStore<{ tracks: unknown[] }>({ initialData: { tracks: [] } });
    nativeRuntime.tracks = tracks;
    return {
        ...actual,
        resolveEligibleClipWriteTarget: vi.fn<
            typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget
        >(() => ({ status: 'ineligible' })),
        adjustmentLayerStore: { value: null },
        gainEnvelopeStore: { value: null },
        getTrackEligibility: vi.fn(() => ({ acceptsRecording: true })),
        markerStore: { value: null },
        updateClipInStore: vi.fn(() => false),
        warpStateStore: { value: null },

        trackStore: tracks,
        takeLaneStore: {
            get value() {
                return takeLaneStoreState.value;
            },
        },
        activeRecordingRef: {
            get current() {
                return activeRecordingRefState.current;
            },
        },
    };
});
vi.mock('../../../stores/transportStore', () => ({
    transportStore: {
        get value() {
            return transportStoreState.value;
        },
        // The real updateTransportState merges a patch through
        // transportStore.set; wire it to the holder so the live integration
        // path runs instead of a mock that vi.mock fails to bind here.
        set(next: typeof defaultTransportState | null) {
            transportStoreState.value = next;
        },
    },
}));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: {
        get value() {
            return tempoMapStoreState.value;
        },
    },
}));
// Arrangement + Automation mock holders (same binding-split workaround).
const arrangementMocks = {
    startRecording: vi.fn<
        (...args: Parameters<typeof startRecording>) => { trackId: string; id: string; startBeat: number }[]
    >(() => []),
    // The real `stopRecording` is async: its promise is the take's commit, which
    // the recording lifecycle tracks.
    stopRecording: vi.fn<typeof stopRecording>(() => Promise.resolve('closed')),
    addTakeLane: vi.fn(),
    addTake: vi.fn(),
    stageRecordingTake: vi.fn(),
    commitRecording: vi.fn<typeof commitRecording>(() => Promise.resolve()),
    updateClip: vi.fn(),
    discardRecording: vi.fn(),
    updateTransportState: vi.fn(),
};
const notifyUserMock = vi.fn<(message: string, level: string) => void>();
const automationMocks = {
    startAutomationRecording: vi.fn(),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
};

function expectPunchAdmission(beat: number, startContextSeconds: number, endContextSeconds: number): void {
    const admission = arrangementMocks.startRecording.mock.calls[0];
    expect(admission?.slice(0, 3)).toEqual([beat, undefined, undefined]);
    const bound = admission?.[3]?.();
    expect(bound).toMatchObject({
        status: 'bounded',
        startContextSeconds: expect.closeTo(startContextSeconds, 10),
        ending: { contextSeconds: expect.closeTo(endContextSeconds, 10), midiPosition: { beat: 24, passIndex: 0 } },
    });
}

function publishPunchInput(): void {
    audioEngineMocks.startAudioRecording.mockImplementation((_trackId, _terminal, _inputId, register) => {
        const contextSeconds = ctxTime.now;
        register?.(() => ({ status: 'captured', contextSeconds, capturedThroughContextSeconds: ctxTime.now }));
        return Promise.resolve(true);
    });
}
const evaluateFollowActionsMock = vi.fn<
    (tracks: unknown[], from: number, to: number) => { jumpToPosition: number | null; shouldStop: boolean }
>(() => ({ jumpToPosition: null, shouldStop: false }));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    prepareRecoveredRecording: vi.fn(),
    admitRecordingCaptureClock: vi.fn((clipId: string) => `fixture-owner:${clipId}`),
    observeRecordingPassEntry: vi.fn(),
    startRecording: (...args: Parameters<typeof startRecording>) => {
        const clips = arrangementMocks.startRecording(...args);
        const state = trackStoreState.value;
        if (state) {
            trackStoreState.value = {
                tracks: state.tracks.map((track) => {
                    if (
                        !track ||
                        typeof track !== 'object' ||
                        !('id' in track) ||
                        !('clips' in track) ||
                        !Array.isArray(track.clips)
                    ) {
                        return track;
                    }
                    const existing: unknown[] = track.clips;
                    const existingIds = new Set(
                        existing.flatMap((clip) => (clip && typeof clip === 'object' && 'id' in clip ? [clip.id] : []))
                    );
                    return {
                        ...track,
                        clips: [
                            ...existing,
                            ...clips.filter((clip) => clip.trackId === track.id && !existingIds.has(clip.id)),
                        ],
                    };
                }),
            };
        }
        activeRecordingRefState.current = clips.map((clip) => clip.id);
        return clips;
    },
    stopRecording: (...args: Parameters<typeof stopRecording>) => {
        activeRecordingRefState.current = [];
        return arrangementMocks.stopRecording(...args);
    },
    resolveClipsWithComping: (_trackId: string, clips: { startBeat: number; endBeat: number }[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        })),
    addTakeLane: (...args: unknown[]) => (arrangementMocks.addTakeLane as (...a: unknown[]) => unknown)(...args),
    addTake: (...args: unknown[]) => (arrangementMocks.addTake as (...a: unknown[]) => unknown)(...args),
    stageRecordingTake: (...args: unknown[]) =>
        (arrangementMocks.stageRecordingTake as (...a: unknown[]) => unknown)(...args),
    commitRecording: (...args: Parameters<typeof commitRecording>) => arrangementMocks.commitRecording(...args),
    updateClip: (...args: unknown[]) => (arrangementMocks.updateClip as (...a: unknown[]) => unknown)(...args),
    discardRecording: (...args: unknown[]) =>
        (arrangementMocks.discardRecording as (...a: unknown[]) => unknown)(...args),
    updateTransportState: (...args: unknown[]) =>
        (arrangementMocks.updateTransportState as (...a: unknown[]) => unknown)(...args),
    takeOwnsRecordingRoot: vi.fn(() => true),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: (...args: unknown[]) => (notifyUserMock as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    projectCommittedGroove: <Event>({ events }: { events: readonly Event[] }): readonly Event[] => events,
    shouldPlayMidiEvent: ({ probabilityPercent }: { probabilityPercent: number }) => {
        if (probabilityPercent <= 0) {
            return false;
        }
        if (probabilityPercent >= 100) {
            return true;
        }
        throw new Error('This scheduler fixture requires deterministic note probability');
    },
    adaptGrooveTemplateForConsumer: vi.fn(),
    getGrooveTemplate: vi.fn(),
    getScopedGrooveAssignment: vi.fn(),
    getScopedGrooveConsumerId: vi.fn(),
    getStraightGrooveTemplateId: vi.fn(),
    projectDrumPreviewCandidateNotes: vi.fn(),
    restoreGrooveAssignment: vi.fn(),

    isOverdubLanding: () => false,
    countSettledOverdubPasses: () => 0,
    waitForOverdubLanding: () => Promise.resolve(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    nativeRuntime.audio = actual;
    return {
        ...actual,
        ensureCachedAudioBuffersDurable: vi.fn(),
        createNativeRecordingCaptureClock: () => ({ last: null, read: () => ({ carrier: 'browser' as const }) }),
        analyzePitchForClip: vi.fn(),
        ensureBusStrip: vi.fn(),
        getEngineState: vi.fn(),
        removeSend: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        wireSidechainRoute: vi.fn(),

        // A held note that survived would still have a change due, so a test that expects none sees it.
        advanceNoteExpression: ({ timeline }: { timeline: unknown }) => ({
            timeline,
            changes: [{ beat: 2, frame: 96_000, expression: { pressure: 80 } }],
        }),
        getAudioContext: () => audioEngineMocks.getAudioContext(),
        getTrackStrip: vi.fn(),
        getCompensationDelay: (...args: unknown[]) =>
            (audioEngineMocks.getCompensationDelay as (...a: unknown[]) => unknown)(...args),
        getMixLatencySeconds: (...args: unknown[]) =>
            (audioEngineMocks.getMixLatencySeconds as (...a: unknown[]) => unknown)(...args),
        AudioEngineToken: {
            get context() {
                return audioEngineMocks.getAudioContext();
            },
            setTransportInfo: (...args: unknown[]) =>
                (audioEngineMocks.audioEngine.setTransportInfo as (...a: unknown[]) => unknown)(...args),
        },
        readAudioEngine: () => ({
            get context() {
                return audioEngineMocks.getAudioContext();
            },
            setTransportInfo: (...args: unknown[]) =>
                (audioEngineMocks.audioEngine.setTransportInfo as (...a: unknown[]) => unknown)(...args),
        }),
        stopAllScheduled: (...args: unknown[]) =>
            (audioEngineMocks.stopAllScheduled as (...a: unknown[]) => unknown)(...args),
        startAudioRecording: (...args: unknown[]) =>
            (audioEngineMocks.startAudioRecording as (...a: unknown[]) => unknown)(...args),
        prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
        armPreparedAudioRecordingStart: vi.fn(() => true),
        releasePreparedAudioRecording: vi.fn(),
        stopAudioRecording: (...args: unknown[]) =>
            (audioEngineMocks.stopAudioRecording as (...a: unknown[]) => unknown)(...args),
        cacheAudioBuffer: (...args: unknown[]) =>
            (audioEngineMocks.cacheAudioBuffer as (...a: unknown[]) => unknown)(...args),
        refreshSidechainAlignment: (...args: unknown[]) =>
            (audioEngineMocks.refreshSidechainAlignment as (...a: unknown[]) => unknown)(...args),
        scheduleAdjustmentLayers: (...args: unknown[]) =>
            (audioEngineMocks.scheduleAdjustmentLayers as (...a: unknown[]) => unknown)(...args),
        readNativeEnginePlayheadSeconds: (...args: unknown[]) =>
            (audioEngineMocks.readNativeEnginePlayheadSeconds as (...a: unknown[]) => unknown)(...args),
    };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    startAutomationRecording: (...args: unknown[]) =>
        (automationMocks.startAutomationRecording as (...a: unknown[]) => unknown)(...args),
    applyModulation: (...args: unknown[]) => (automationMocks.applyModulation as (...a: unknown[]) => unknown)(...args),
    applyModulationToEngine: (...args: unknown[]) =>
        (automationMocks.applyModulationToEngine as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../../evaluateFollowActions', () => ({
    evaluateFollowActions: (...args: unknown[]) => (evaluateFollowActionsMock as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(() => new Set<string>()),
}));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
vi.mock('../../scheduling/resetMetronomeBeat', () => ({ resetMetronomeBeat: vi.fn() }));
vi.mock('../../scheduling/scheduleAudioClips', () => ({ scheduleAudioClips: vi.fn() }));
vi.mock('../../scheduling/scheduleMetronome', () => ({ scheduleMetronome: vi.fn() }));
vi.mock('../../scheduling/scheduleMidiNotes', () => ({ scheduleMidiNotes: vi.fn(() => Promise.resolve()) }));
vi.mock('../../transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: vi.fn(() => Promise.resolve()) }));
vi.mock('../../../repositories/transport/updateTransportState', () => ({ updateTransportState: vi.fn() }));

function playingState(overrides: Partial<typeof defaultTransportState> = {}): typeof defaultTransportState {
    return { ...defaultTransportState, isPlaying: true, playheadPosition: 0, ...overrides };
}

function recordingTrack(
    input: Omit<Partial<Track>, 'clips'> &
        Pick<Track, 'id' | 'kind'> & {
            clips: (Partial<Clip> & Pick<Clip, 'id'>)[];
        }
): Track {
    const track = createTrack({ id: input.id, name: input.id, kind: input.kind, withoutDefaultDevice: true });
    return {
        ...track,
        ...input,
        clips: input.clips.map((clip) => ({
            trackId: input.id,
            name: clip.id,
            type: input.kind === 'midi' ? 'midi' : 'audio',
            startBeat: 0,
            endBeat: clip.startBeat ?? 0,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: track.color,
            locked: false,
            muted: false,
            ...clip,
        })),
    };
}

function retainedAudioBuffer(): AudioBuffer {
    const pcm = new Float32Array([0.1, -0.2, 0.3, -0.4]);
    const channel = (index: number) => {
        if (index !== 0) {
            throw new RangeError('The retained fixture has exactly one channel.');
        }
        return pcm;
    };
    const buffer: AudioBuffer = {
        length: pcm.length,
        numberOfChannels: 1,
        sampleRate: 48_000,
        duration: pcm.length / 48_000,
        getChannelData: channel,
        copyFromChannel: (destination, index, start = 0) => destination.set(channel(index).subarray(start)),
        copyToChannel: (input, index, start = 0) => channel(index).set(input, start),
    };
    return buffer;
}

function scheduledSource(
    context: AudioContext,
    buffer: AudioBuffer,
    startTime: number,
    compensationSeconds: number
): SourceWithFade {
    function connect(destination: AudioNode, output?: number, input?: number): AudioNode;
    function connect(destination: AudioParam, output?: number): void;
    function connect(destination: AudioNode | AudioParam, _output?: number, _input?: number): AudioNode | void {
        if ('numberOfInputs' in destination) {
            return destination;
        }
        return undefined;
    }
    function disconnect(): void;
    function disconnect(output: number): void;
    function disconnect(destination: AudioNode): void;
    function disconnect(destination: AudioNode, output: number): void;
    function disconnect(destination: AudioNode, output: number, input: number): void;
    function disconnect(destination: AudioParam): void;
    function disconnect(destination: AudioParam, output: number): void;
    function disconnect(_destination?: AudioNode | AudioParam | number, _output?: number, _input?: number): void {
        // This scheduling double has no graph edges to detach.
    }
    const parameter = (): AudioParam => ({
        automationRate: 'a-rate',
        defaultValue: 1,
        minValue: -Infinity,
        maxValue: Infinity,
        value: 1,
        cancelAndHoldAtTime: vi.fn<AudioParam['cancelAndHoldAtTime']>(),
        cancelScheduledValues: vi.fn<AudioParam['cancelScheduledValues']>(),
        exponentialRampToValueAtTime: vi.fn<AudioParam['exponentialRampToValueAtTime']>(),
        linearRampToValueAtTime: vi.fn<AudioParam['linearRampToValueAtTime']>(),
        setTargetAtTime: vi.fn<AudioParam['setTargetAtTime']>(),
        setValueAtTime: vi.fn<AudioParam['setValueAtTime']>(),
        setValueCurveAtTime: vi.fn<AudioParam['setValueCurveAtTime']>(),
    });
    return Object.assign(new EventTarget(), {
        context,
        buffer,
        onended: null,
        numberOfInputs: 0,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: 'max' as const,
        channelInterpretation: 'speakers' as const,
        playbackRate: parameter(),
        detune: parameter(),
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        connect,
        disconnect,
        start: vi.fn<AudioBufferSourceNode['start']>(),
        stop: vi.fn<AudioBufferSourceNode['stop']>(),
        compensationSeconds,
        scheduledTrackId: 'fenced-programme',
        scheduledBufferId: 'fenced-programme-buffer',
        scheduledStartTime: startTime + compensationSeconds,
        scheduledEndTime: Infinity,
    });
}

function installRetainedSource(context: AudioContext) {
    const buffer = retainedAudioBuffer();
    const source = {
        buffer: null,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
    };
    const descriptor = Object.getOwnPropertyDescriptor(context, 'createBufferSource');
    Object.defineProperty(context, 'createBufferSource', { configurable: true, value: () => source });
    return {
        buffer,
        source,
        restore: () => {
            if (descriptor === undefined) {
                Reflect.deleteProperty(context, 'createBufferSource');
            } else {
                Object.defineProperty(context, 'createBufferSource', descriptor);
            }
        },
    };
}

type SchedulerWorkerHarness = {
    onmessage: ((event: { data: unknown }) => void) | null;
};

let schedulerTickSequence = 0;

function emitSchedulerTick(worker: SchedulerWorkerHarness, generation = schedulerSession.generation): void {
    schedulerTickSequence++;
    const receivedAtMs = performance.timeOrigin + performance.now();
    worker.onmessage?.({
        data: {
            type: 'tick',
            generation,
            sequence: schedulerTickSequence,
            scheduledAtMs: receivedAtMs - 2,
            // Stamped at send time: the scheduler drops ticks sent before an overrunning tick settled.
            sentAtMs: receivedAtMs,
        },
    });
}

async function runSchedulerTick(worker: SchedulerWorkerHarness): Promise<void> {
    const generation = schedulerSession.generation;
    const settled = schedulerTimingDiagnostics.snapshot().ticksSettled;
    emitSchedulerTick(worker, generation);
    await vi.waitFor(
        () => {
            expect(schedulerSession.generation).toBe(generation);
            expect(schedulerTimingDiagnostics.snapshot().ticksSettled).toBe(settled + 1);
        },
        { interval: 1 }
    );
    expect(
        vi
            .mocked(logger.error)
            .mock.calls.filter(
                ([error]) => error instanceof Error && error.message === 'Transport scheduler tick failed'
            )
    ).toEqual([]);
}

describe('startPlayheadScheduler', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillActionDispatchRegisteredPorts();
        // Clear the relative-path mocks (resolved to shared spies) and reset
        // every holder spy individually — vi.clearAllMocks() does not reach the
        // holder-held fns behind the forwarder wrappers.
        vi.clearAllMocks();
        vi.mocked(scheduleAudioClips).mockReset();
        for (const fn of [
            ...Object.values(audioEngineMocks),
            ...Object.values(arrangementMocks),
            ...Object.values(automationMocks),
            evaluateFollowActionsMock,
            notifyUserMock,
        ]) {
            if (typeof fn === 'function' && 'mockClear' in fn) {
                (fn as ReturnType<typeof vi.fn>).mockClear();
                (fn as ReturnType<typeof vi.fn>).mockReset();
            }
        }
        for (const fn of Object.values(audioEngineMocks.audioEngine)) {
            if (typeof fn === 'function' && 'mockClear' in fn) {
                (fn as ReturnType<typeof vi.fn>).mockClear();
            }
        }
        // Restore default implementations cleared by mockReset.
        audioEngineMocks.getAudioContext.mockImplementation(() => ({
            get currentTime() {
                return ctxTime.now;
            },
            get baseLatency() {
                return ctxLatency.base;
            },
            get outputLatency() {
                return ctxLatency.output;
            },
        }));
        audioEngineMocks.getCompensationDelay.mockImplementation(() => 0);
        audioEngineMocks.getMixLatencySeconds.mockImplementation(() => 0);
        arrangementMocks.startRecording.mockImplementation(() => []);
        arrangementMocks.stopRecording.mockResolvedValue('closed');
        evaluateFollowActionsMock.mockImplementation(() => ({ jumpToPosition: null, shouldStop: false }));
        transportStoreState.value = playingState();
        tempoMapStoreState.value = { changes: [] };
        trackStoreState.value = { tracks: [] };
        takeLaneStoreState.value = { lanes: [] };
        activeRecordingRefState.current = [];
        ctxTime.now = 0;
        ctxLatency.base = 0;
        ctxLatency.output = 0;
        schedulerTickSequence = 0;
        disposePlayheadScheduler();
        // disposePlayheadScheduler nulls the worker; startPlayheadScheduler will
        // recreate one. Stub the global Worker to a plain object with postMessage
        // so the new Worker(...) call returns something the scheduler can wire.
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
    });

    afterEach(() => {
        disposePlayheadScheduler();
        vi.unstubAllGlobals();
    });

    it('bails immediately when transportStore is null', () => {
        transportStoreState.value = null;

        startPlayheadScheduler();

        expect(automationMocks.startAutomationRecording).not.toHaveBeenCalled();
    });

    it('initialises the scheduler session from the transport position and starts the worker', () => {
        transportStoreState.value = playingState({ playheadPosition: 8, scheduleGrainMs: 25 });

        startPlayheadScheduler();

        // generation advanced, position seeded, metronome reset to the start.
        expect(schedulerSession.accumulatedPosition).toBe(8);
        expect(playheadPositionRef.current).toBe(8);
        // lastScheduledBeat sits just behind the playhead so the first tick
        // schedules the current beat instead of re-emitting behind it.
        expect(schedulerSession.lastScheduledBeat).toBeCloseTo(8 - 0.0001, 6);
        expect(vi.mocked(resetMetronomeBeat)).toHaveBeenCalledWith(8);
        const worker = schedulerSession.worker as unknown as { postMessage: ReturnType<typeof vi.fn> };
        expect(worker.postMessage).toHaveBeenCalledWith({
            type: 'start',
            interval: 25,
            generation: schedulerSession.generation,
        });
    });

    it('draws the cursor from the native engine while that engine is the audible transport', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        ctxTime.now = 0.1;
        // Four seconds on the engine clock is eight beats at the default
        // 120 BPM — nowhere near where one 100 ms tick of local integration
        // would have put the playhead.
        audioEngineMocks.readNativeEnginePlayheadSeconds.mockReturnValue(4);

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(playheadPositionRef.current).toBeCloseTo(8, 6);
        // The scheduling clock is untouched: the engine reading moves the
        // cursor, not the window notes are emitted into.
        expect(schedulerSession.accumulatedPosition).toBeLessThan(1);
    });

    it('keeps the actual native programme reader through temporary audition suppression and a loop seam', async () => {
        const audio = nativeRuntime.audio;
        if (audio === null) {
            throw new Error('The public audio fixture did not initialize.');
        }
        const arrangement = await import('#/modules/Arrangement/useCases');
        const stores = await import('#/modules/Arrangement/stores');
        expect(stores.trackStore).toBe(nativeRuntime.tracks);
        const frames = new Map<string, Parameters<typeof animationScheduler.register>[1]>();
        const register = vi.spyOn(animationScheduler, 'register').mockImplementation((id, callback) => {
            frames.set(id, callback);
        });
        const unregister = vi.spyOn(animationScheduler, 'unregister').mockImplementation((id) => {
            frames.delete(id);
        });
        const applied = () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
            engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:0',
            admittedBatch: ++nativeWire.fence,
        });
        const bridgeDescriptor = Object.getOwnPropertyDescriptor(window, 'sourdaw');
        Object.defineProperty(window, 'sourdaw', {
            configurable: true,
            value: { invoke: invokeNative } satisfies Pick<SourdawDesktopBridge, 'invoke'>,
        });
        nativeWire.fence = 0;
        nativeWire.position = 1.9;
        nativeWire.wraps = 0;
        nativeWire.apply.mockImplementation(async () => applied());
        const track = arrangement.createTrack({ id: 'native-programme', name: 'Native programme', kind: 'midi' });
        const device = track.devices[0];
        if (device === undefined) {
            throw new Error('The public track constructor must supply its instrument.');
        }
        track.devices = [{ ...device, type: 'fermenter', parameterValues: {} }];
        trackStoreState.value = { tracks: [track] };
        expect(stores.trackStore.value).toBe(trackStoreState.value);
        transportStoreState.value = playingState({ playheadPosition: 0, isLooping: true, loopStart: 0, loopEnd: 4 });
        let audition: ReturnType<typeof audio.playExclusiveAudioBufferPreview> | undefined;
        const restoration = Promise.withResolvers<ReturnType<typeof applied>>();
        const retained = installRetainedSource(audio.readAudioEngine().context);
        try {
            const session = await audio.startNativeLiveGraphSession({
                positionSeconds: 0,
                transport: { kind: 'held', webAudioRollingSince: () => null },
                transportMaps: {
                    tempo: [{ startSeconds: 0, beatsPerMinute: 120 }],
                    timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
                    loopRegion: { enabled: false, startSeconds: 0, endSeconds: 0 },
                },
                sampleRate: 48_000,
            });
            expect(session.outcome).toBe('started');
            expect(nativeWire.apply).toHaveBeenCalledWith([
                expect.objectContaining({
                    schemaVersion: 1,
                    replaceTopology: true,
                    timelineLease: 'scheduler-native-lease',
                    commands: expect.arrayContaining([
                        { kind: 'set-monitor-shadow', shadowed: false },
                        { kind: 'set-transport', playing: false, positionSeconds: 0 },
                        expect.objectContaining({
                            kind: 'create-track-strip',
                            trackId: 'native-programme',
                            contributesAudio: true,
                        }),
                    ]),
                }),
            ]);
            const poll = () => {
                for (const frame of frames.values()) {
                    frame(performance.now(), 0);
                }
            };
            poll();
            await vi.waitFor(() => expect(audio.readNativeEnginePlayheadSeconds()).toBe(1.9));
            audition = audio.playExclusiveAudioBufferPreview({
                buffer: retained.buffer,
                gain: 1,
                isCurrent: () => true,
                onEnded: vi.fn(),
            });
            await audition.ready;
            expect(retained.source.buffer).toBe(retained.buffer);
            expect(retained.source.start).toHaveBeenCalledTimes(1);
            audioEngineMocks.readNativeEnginePlayheadSeconds.mockImplementation(audio.readNativeEnginePlayheadSeconds);
            startPlayheadScheduler();
            const worker = schedulerSession.worker as unknown as {
                onmessage: ((event: { data: unknown }) => void) | null;
            };
            ctxTime.now = 0.1;
            emitSchedulerTick(worker);
            await vi.waitFor(() => expect(playheadPositionRef.current).toBeCloseTo(3.8, 6));
            await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
            nativeWire.apply.mockReturnValueOnce(restoration.promise);
            const restoring = audition.stop();
            expect(retained.source.stop).toHaveBeenCalledTimes(1);
            nativeWire.position = 0.1;
            nativeWire.wraps = 1;
            poll();
            await vi.waitFor(() => expect(audio.readNativeEnginePlayheadSeconds()).toBe(0.1));
            ctxTime.now = 0.2;
            emitSchedulerTick(worker);
            await vi.waitFor(() => expect(playheadPositionRef.current).toBeCloseTo(0.2, 6));
            expect(schedulerSession.accumulatedPosition).toBeLessThan(1);
            restoration.resolve(applied());
            await restoring;
        } finally {
            try {
                restoration.resolve(applied());
                await audition?.stop();
                await audio.stopNativeLiveGraphSession({ positionSeconds: 0 });
            } finally {
                retained.restore();
                if (bridgeDescriptor === undefined) {
                    Reflect.deleteProperty(window, 'sourdaw');
                } else {
                    Object.defineProperty(window, 'sourdaw', bridgeDescriptor);
                }
                register.mockRestore();
                unregister.mockRestore();
            }
        }
    });

    it('keeps the cursor on its own integration when no engine answers', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        ctxTime.now = 0.1;
        audioEngineMocks.readNativeEnginePlayheadSeconds.mockReturnValue(null);

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(playheadPositionRef.current).toBe(schedulerSession.accumulatedPosition);
    });

    it('runs a tick that schedules metronome, midi, audio, and automation in order', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMetronome)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleAudioClips)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(applyAutomation)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(applyVcaGains)).toHaveBeenCalledTimes(1);
        expect(audioEngineMocks.refreshSidechainAlignment).toHaveBeenCalledTimes(1);
        expect(audioEngineMocks.scheduleAdjustmentLayers).toHaveBeenCalledTimes(1);
        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(1);
        expect(schedulerTimingDiagnostics.snapshot().ticksSettled).toBe(1);
    });

    it('forwards the rolling tick clock to the ordinary audio window', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        ctxTime.now = 10;
        startPlayheadScheduler();
        const worker = schedulerSession.worker;
        if (!worker) {
            throw new Error('Scheduler worker was not created');
        }
        ctxTime.now = 10 + 256 / 48000;
        await runSchedulerTick({
            onmessage: ({ data }) => worker.onmessage?.(new MessageEvent('message', { data })),
        });
        const metronomeCall = vi.mocked(scheduleMetronome).mock.calls[0]!;
        const audioCall = vi.mocked(scheduleAudioClips).mock.calls[0]!;
        expect(audioCall[8]?.rollingSchedulingAnchor).toBe(metronomeCall[4]);
        expect(metronomeCall[4]).toBe(10 + 256 / 48000);
    });

    it('skips a tick when a prior tick is still in flight', async () => {
        transportStoreState.value = playingState();
        // scheduleMidiNotes resolves on the next microtask; the second tick
        // message arriving before it resolves must no-op via tickInFlight.
        const midiScheduling: { resolve(): void } = { resolve() {} };
        vi.mocked(scheduleMidiNotes).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    midiScheduling.resolve = resolve;
                })
        );
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        // Second tick before the first resolves: tickInFlight guard skips it.
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledTimes(1);
        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(2);
        expect(schedulerTimingDiagnostics.snapshot().ticksSkippedInFlight).toBe(1);
        midiScheduling.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(schedulerTimingDiagnostics.snapshot().ticksSettled).toBe(1);
    });

    // `onmessage` filters a stale generation before it ever calls `tick`, so the
    // guard inside `tick` only earns its place if the session can be retired
    // between the two. `recordTickMessage` runs in exactly that gap; driving the
    // retirement from there reaches the retired `tick` body directly.
    //
    // Without the guard, that tick claims `tickInFlight`, `runTick` bails on the
    // generation, and the `finally` refuses to release a flag owned by another
    // generation — leaving it stuck true, so the live session skips every tick
    // at the in-flight guard and the playhead freezes while still reporting
    // playback.
    it('does not let a tick retired between the message filter and the tick body claim the in-flight flag', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        startPlayheadScheduler();
        const staleWorker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        const recordTickMessage = vi
            .spyOn(schedulerTimingDiagnostics, 'recordTickMessage')
            .mockImplementationOnce(() => {
                schedulerSession.generation += 1;
            });

        emitSchedulerTick(staleWorker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        recordTickMessage.mockRestore();

        expect(schedulerSession.tickInFlight).toBe(false);

        // The next session must still run. 0.1s at 120bpm advances it by 0.2
        // beats — it only moves if the retired tick left the flag alone.
        startPlayheadScheduler();
        const activeWorker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        ctxTime.now = 0.1;
        emitSchedulerTick(activeWorker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMetronome)).toHaveBeenCalledTimes(1);
        expect(schedulerSession.accumulatedPosition).toBeCloseTo(0.2, 5);
        expect(schedulerTimingDiagnostics.snapshot().ticksSkippedInFlight).toBe(0);
    });

    it('halts the tick when transport is no longer current (not playing)', async () => {
        transportStoreState.value = playingState();

        startPlayheadScheduler();
        // Flip to not-playing AFTER setup so the cancellation guard fires in runTick.
        transportStoreState.value = playingState({ isPlaying: false });
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMetronome)).not.toHaveBeenCalled();
    });

    it('advances by the whole audio time a main-thread stall left and opens the window at the playhead', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        // Init reads currentTime 0 → lastTickTime seeded at 0.
        startPlayheadScheduler();
        // No tick runs for 10 s while the context keeps rendering: a suspended
        // context would not have advanced `currentTime` at all.
        ctxTime.now = 10;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        // 10 s at 120 BPM: the playhead is where the audio clock is, beat 20.
        expect(schedulerSession.accumulatedPosition).toBeCloseTo(20, 9);
        // The 20 beats the stall passed are not replayed: every window opens at
        // the playhead, and the MIDI window is a relocation that chases the
        // stored controllers there.
        expect(vi.mocked(scheduleMetronome).mock.calls[0]?.[0]).toBeCloseTo(20, 9);
        expect(vi.mocked(scheduleAudioClips).mock.calls[0]?.[0]).toBeCloseTo(20, 9);
        const midiWindow = vi.mocked(scheduleMidiNotes).mock.calls[0];
        expect(midiWindow?.[0]).toBeCloseTo(20, 9);
        expect(midiWindow?.[8]).toBe(true);
        expect(vi.mocked(panicYeastRuntime)).toHaveBeenCalledTimes(1);
    });

    it('keeps the continuing window when a gap past the look-ahead leaves it less than one look-ahead overdue', async () => {
        transportStoreState.value = playingState({ playheadPosition: 0 });
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        ctxTime.now = 0.0625;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        const continuingFrom = schedulerSession.lastScheduledBeat;
        vi.mocked(scheduleMidiNotes).mockClear();

        // A 0.125 s gap (exact in binary) outruns the 0.1 s look-ahead, but the
        // window it continues ended 0.025 s ago: its events play that late.
        ctxTime.now = 0.1875;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const midiWindow = vi.mocked(scheduleMidiNotes).mock.calls[0];
        expect(midiWindow?.[0]).toBe(continuingFrom);
        expect(midiWindow?.[8]).toBe(false);
        expect(vi.mocked(panicYeastRuntime)).not.toHaveBeenCalled();
    });

    /**
     * The worklet readers behind this SAB write measure their material in
     * seconds and hold no tempo map, so the beat alone leaves them dividing it
     * by the tempo in force — flat across a tempo change the transport already
     * integrated. Publishing the integration removes the second clock.
     */
    it('publishes the song seconds the tempo map integrates beside the beat', async () => {
        const changes = [
            { id: 't1', beat: 0, tempo: 120, curve: 'instant' as const },
            { id: 't2', beat: 8, tempo: 60, curve: 'instant' as const },
        ];
        tempoMapStoreState.value = { changes };
        transportStoreState.value = playingState({ playheadPosition: 8 });

        startPlayheadScheduler();
        // 0.1 s of clock at the 60 BPM now in force: 0.1 beats past beat 8.
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        const call = audioEngineMocks.audioEngine.setTransportInfo.mock.calls.at(-1) as
            [number, number, number, boolean] | undefined;
        expect(call).toBeDefined();
        const [beat, positionSeconds, tempo] = call!;
        expect(beat).toBeCloseTo(8.1, 9);
        expect(tempo).toBe(60);
        // 4 s spent on the 120 BPM stretch plus 0.1 s past the change.
        expect(positionSeconds).toBeCloseTo(secondsBetweenBeats(changes, 0, beat, defaultTransportState.tempo), 12);
        expect(positionSeconds).toBeCloseTo(4.1, 9);
        // Dividing the beat by the tempo beside it reads 8.1 s here.
        expect(positionSeconds).not.toBeCloseTo((beat / tempo) * 60, 3);
    });

    it('clears the dedup Sets and stops active sources when the tempo map changes mid-playback', async () => {
        transportStoreState.value = playingState();
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        // Mutate the tempo-map identity so liveChanges !== lastTempoMapChanges.
        tempoMapStoreState.value = { changes: [{ id: 't1', beat: 0, tempo: 140, curve: 'instant' }] };
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(audioEngineMocks.stopAllScheduled).toHaveBeenCalled();
        expect(schedulerSession.scheduledAudioClips.size).toBe(0);
        // lastTempoMapChanges now matches the new identity.
        expect(schedulerSession.lastTempoMapChanges).toBe(tempoMapStoreState.value?.changes);
    });

    it('forgets the expression changes a previous playback parked, which a play pressed during a pause would keep', () => {
        // A play pressed in the pause's recording-flush window skips the pause teardown, so the previous
        // playback's parked changes are still here when the new one starts.
        holdNoteExpression({
            trackId: 'track-1',
            pitch: 64,
            channel: 0,
            receiverId: 'device-1',
            releaseBeat: 4,
            followsChannelBend: false,
            timeline: {
                noteChannel: 0,
                startFrame: 0,
                releaseFrame: 192_000,
                frameAtBeat: (beat) => beat * 48_000,
                own: { pressure: 10 },
                channel: undefined,
                bendOwner: 'note',
                advancedBeat: Number.NEGATIVE_INFINITY,
                pending: [{ beat: 2, frame: 96_000, expression: { pressure: 80 }, claimsBend: false }],
            },
        });

        startPlayheadScheduler();

        expect(
            takeHeldNoteExpression({
                trackId: 'track-1',
                fromBeat: 0,
                toBeat: 8,
                fromFrame: 0,
                readChannelBend: () => [],
            })
        ).toEqual([]);
    });

    it('wraps the playhead at loopEnd and clears scheduling state for the next pass', async () => {
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
        });
        // Init reads currentTime 0.1 → lastTickTime seeded at 0.1.
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        // A 0.1 s tick, no longer than the look-ahead → 0.2 beats of advance
        // from 3.9 → 4.1, crossing loopEnd 4 and wrapping to 0.1.
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // Wrapped back into the loop region: 0 + (4.1 % 4) = 0.1.
        expect(schedulerSession.accumulatedPosition).toBeCloseTo(0.1, 5);
        expect(vi.mocked(panicYeastRuntime)).toHaveBeenCalledTimes(1);
        expect(audioEngineMocks.stopAllScheduled).toHaveBeenCalled();
        expect(vi.mocked(resetMetronomeBeat)).toHaveBeenCalledWith(expect.closeTo(0.1, 5));
    });

    // The late wrap's fence ran at now + 5 ms, cutting the loop-end tail a
    // compensated source is still owed (it was scheduled its compensation late,
    // so that tail is due past the seam instant). The wrap must fence at the
    // seam it just crossed, per source.
    it('fences each dying-pass source at the late wrap’s seam plus its own compensation (#4784)', async () => {
        const audio = nativeRuntime.audio;
        if (!audio) {
            throw new Error('The public audio fixture did not initialize.');
        }
        const engineContext = audio.readAudioEngine().context;
        const buffer = retainedAudioBuffer();
        audio.cacheAudioBuffer({ bufferId: 'fenced-programme-buffer', buffer });
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'fenced-programme',
                    kind: 'audio',
                    clips: [{ id: 'fenced-clip', startBeat: 0, endBeat: 4, audioBufferId: 'fenced-programme-buffer' }],
                }),
            ],
        };
        const sources = new Map<number, { compensated: SourceWithFade; plain: SourceWithFade }>();
        vi.mocked(scheduleAudioClips).mockImplementation(
            (
                _fromBeat: number,
                _toBeat: number,
                _accumulatedPosition: number,
                _scheduled: Set<string>,
                _frozen: Set<string>,
                activeSources: AudioBufferSourceNode[],
                _transport,
                anchorTime
            ) => {
                if (_scheduled.has('fenced-programme')) {
                    return;
                }
                if (anchorTime === undefined || sources.has(anchorTime)) {
                    throw new Error('The fixture requires one source pair per admitted pass.');
                }
                _scheduled.add('fenced-programme');
                const compensated = scheduledSource(engineContext, buffer, anchorTime, 0.25);
                const plain = scheduledSource(engineContext, buffer, anchorTime, 0);
                compensated.start(anchorTime + 0.25);
                plain.start(anchorTime);
                sources.set(anchorTime, { compensated, plain });
                activeSources.push(compensated, plain);
            }
        );
        // A region at or below the look-ahead (0.2 beats at 120 BPM) never arms
        // the scheduled seam, so every wrap here is the late one.
        transportStoreState.value = playingState({
            playheadPosition: 0,
            isLooping: true,
            loopStart: 0,
            loopEnd: 0.125,
        });
        ctxTime.now = 0.25;
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };

        // The owner admits each future pass and fences it eagerly. The pass
        // opening at 0.3125 ends at the physical seam 0.375.
        ctxTime.now = 0.3125;
        await runSchedulerTick(worker);
        ctxTime.now = 0.375;
        await runSchedulerTick(worker);
        const dyingPass = sources.get(0.3125);
        expect(dyingPass).toBeDefined();
        const { plain, compensated } = dyingPass!;
        expect(plain.start).toHaveBeenCalledWith(0.3125);
        expect(compensated.start).toHaveBeenCalledWith(0.5625);
        expect(new Set([...sources.values()].flatMap((pair) => [pair.plain, pair.compensated])).size).toBe(
            sources.size * 2
        );
        expect(schedulerSession.activeAudioSources).not.toContain(plain);
        expect(schedulerSession.activeAudioSources).not.toContain(compensated);

        // Each 0.0625 s tick (exact in binary, so no rounding moves the seam)
        // advances exactly the region's 0.125 beats and lands the playhead on
        // loopEnd, so the seam instant is the tick's own clock (0.375).
        // Unfixed, both sources are stopped at the tick's clock and the
        // compensated tail never plays.
        expect(plain.stop).toHaveBeenCalledWith(0.375);
        expect(compensated.stop).toHaveBeenCalledWith(expect.closeTo(0.625, 9));
    });

    it('plays straight through without wrapping when starting playback at or past loopEnd (#4117)', async () => {
        transportStoreState.value = playingState({
            playheadPosition: 4.5,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // Advance linearly past 4.5 by 0.2 beats to 4.7, NOT wrapping to 0.7.
        expect(schedulerSession.accumulatedPosition).toBeCloseTo(4.7, 5);
        expect(vi.mocked(panicYeastRuntime)).not.toHaveBeenCalled();
        expect(audioEngineMocks.stopAllScheduled).not.toHaveBeenCalled();
    });

    it('plays straight through without wrapping when starting playback exactly at loopEnd (#4117)', async () => {
        transportStoreState.value = playingState({
            playheadPosition: 4.0,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // Advance linearly from 4.0 by 0.2 beats to 4.2, NOT wrapping to 0.2.
        expect(schedulerSession.accumulatedPosition).toBeCloseTo(4.2, 5);
        expect(vi.mocked(panicYeastRuntime)).not.toHaveBeenCalled();
        expect(audioEngineMocks.stopAllScheduled).not.toHaveBeenCalled();
    });

    it('opens a take lane and adds a take referencing the recording clip for each armed track on a loop wrap while recording', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        takeLaneStoreState.value = null;
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        expect(arrangementMocks.addTakeLane).not.toHaveBeenCalled();
        // The take names the clip that is actually recording the pass — the id
        // `startRecording` pushed into activeRecordingRef, not a synthesized
        // string: comp resolution drops a take whose clipId matches no clip.
        // The trailing offset is the pass's position inside the shared
        // recording buffer: the first wrap re-reads the clip origin (pass 1).
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
    });

    it('skips the take-lane open when the armed track already has a lane on a loop wrap', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        takeLaneStoreState.value = { lanes: [{ trackId: 'rec-1', takes: [] }] };
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });

        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // Lane already exists → no new lane created, but a take referencing the
        // recording clip is still added, at the pass's own buffer offset.
        expect(arrangementMocks.addTakeLane).not.toHaveBeenCalled();
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
    });

    it('adds no take and no lane on a loop wrap for an armed track with no actively recording clip', async () => {
        trackStoreState.value = {
            tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [{ id: 'clip-rec-1' }] })],
        };
        // Armed, but `startRecording` never opened a clip (overdub merged into
        // an existing clip, or the track is not recording-eligible): a take here
        // would reference no clip and comp resolution would silently skip it.
        activeRecordingRefState.current = [];
        takeLaneStoreState.value = null;
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        expect(arrangementMocks.addTakeLane).not.toHaveBeenCalled();
        expect(arrangementMocks.addTake).not.toHaveBeenCalled();
        expect(arrangementMocks.stageRecordingTake).not.toHaveBeenCalled();
    });

    it('pairs each loop-wrap take with the recording clip of its own armed track, not a pre-existing clip or a clip of another track', async () => {
        // Two armed tracks recording the same session, each with a distinct
        // active clip sitting MIDWAY in its clips array between two pre-existing
        // clips, and the ref holder listing them in the OPPOSITE order to the
        // armed tracks. Resolving against the wrong track, zipping the ref
        // array against track order, or falling back to clips[0] / clips.at(-1)
        // while anything records all mint takes this spec rejects: the
        // id-to-track pairing must be exact for comp resolution to find the
        // clip.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-a',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-old-a1' }, { id: 'clip-rec-a', startBeat: 0 }, { id: 'clip-old-a2' }],
                }),
                recordingTrack({
                    id: 'rec-b',
                    armed: true,
                    kind: 'midi',
                    clips: [{ id: 'clip-old-b1' }, { id: 'clip-rec-b', startBeat: 0 }, { id: 'clip-old-b2' }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-b', 'clip-rec-a'];
        takeLaneStoreState.value = null;
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // Both armed tracks stage their wrap take; neither opens take-lane
        // history, because the whole recording commits as one entry.
        expect(arrangementMocks.addTakeLane).not.toHaveBeenCalled();
        expect(arrangementMocks.addTake).not.toHaveBeenCalled();
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledTimes(2);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-a',
            clipId: 'clip-rec-a',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-b',
            clipId: 'clip-rec-b',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
            recordingPassIndex: 0,
        });
    });

    it('adds a loop-wrap take lane and take for the armed track only, never for an unarmed track whose clip id sits in the recording ref', async () => {
        // The hazard state: an unarmed track whose clip id IS in the ref —
        // disarm mid-take, or ref churn that outlived the disarm. The wrap-take
        // block's armed filter is the only thing standing between that track
        // and a lane + take it never asked for.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-armed',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-armed', startBeat: 0 }],
                }),
                recordingTrack({
                    id: 'rec-unarmed',
                    armed: false,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-unarmed', startBeat: 0 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-armed', 'clip-rec-unarmed'];
        takeLaneStoreState.value = null;
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        // The armed track alone gets its staged take; no lane history is opened.
        expect(arrangementMocks.addTakeLane).not.toHaveBeenCalled();
        expect(arrangementMocks.addTake).not.toHaveBeenCalled();
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledTimes(1);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-armed',
            clipId: 'clip-rec-armed',
            name: 'Take 1',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
        // The unarmed track is never the subject of the call, even though its
        // clip id sits in the ref.
        const stagedCalls = arrangementMocks.stageRecordingTake.mock.calls as unknown as { trackId: string }[][];
        expect(stagedCalls.map((call) => call[0]?.trackId)).not.toContain('rec-unarmed');
    });

    it('gives each loop pass its own source offset so wrap takes address distinct segments of the shared recording clip', async () => {
        // Two complete passes of loop [0,4) recorded into ONE continuous clip:
        // the first wrap mints pass 1's take at the clip origin, the second
        // mints pass 2's take one loop length deeper into the same buffer.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        // The lane as `startRecording` left it: the initial take covering the
        // whole recording, referencing the same clip.
        const initialTake = { id: 'take-initial', clipId: 'clip-rec-1', name: 'Take 1', startBeat: 0, endBeat: 0 };
        takeLaneStoreState.value = { lanes: [{ trackId: 'rec-1', takes: [initialTake] }] };
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };

        // Wrap 1: pass 1 just completed; its material sits at the clip origin.
        ctxTime.now = 0.2;
        await runSchedulerTick(worker);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledTimes(1);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });

        // The lane as wrap 1 left it: the initial take plus pass 1's take.
        takeLaneStoreState.value = {
            lanes: [
                {
                    trackId: 'rec-1',
                    takes: [
                        initialTake,
                        { id: 'take-pass-1', clipId: 'clip-rec-1', name: 'Take 2', startBeat: 0, endBeat: 4 },
                    ],
                },
            ],
        };

        // Wrap 2: pass 2 just completed; its PCM sits one loop length deeper
        // into the continuous buffer, so the take must carry that offset.
        schedulerSession.accumulatedPosition = 3.9;
        ctxTime.now = 0.3;
        await runSchedulerTick(worker);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledTimes(2);
        expect(arrangementMocks.stageRecordingTake).toHaveBeenLastCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 3',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 4,
            passEndContextSeconds: expect.closeTo(0.25, 10),
        });
    });

    it('mints no take for a partial final loop pass', async () => {
        // Pass 3 stops two beats in: no wrap fires, so no take exists for the
        // incomplete pass — the finalized whole-recording take is the only
        // witness of it, exactly as for a flat recording.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        const initialTake = { id: 'take-initial', clipId: 'clip-rec-1', name: 'Take 1', startBeat: 0, endBeat: 0 };
        const takeAfterTwoWraps = [
            initialTake,
            { id: 'take-pass-1', clipId: 'clip-rec-1', name: 'Take 2', startBeat: 0, endBeat: 4 },
            { id: 'take-pass-2', clipId: 'clip-rec-1', name: 'Take 3', startBeat: 0, endBeat: 4 },
        ];
        takeLaneStoreState.value = { lanes: [{ trackId: 'rec-1', takes: takeAfterTwoWraps }] };
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };

        // The playhead sits mid pass 3; the tick advances within the loop.
        schedulerSession.accumulatedPosition = 2;
        ctxTime.now = 0.2;
        await runSchedulerTick(worker);

        expect(schedulerSession.accumulatedPosition).toBeCloseTo(2.2, 5);
        expect(arrangementMocks.addTake).not.toHaveBeenCalled();
        expect(arrangementMocks.stageRecordingTake).not.toHaveBeenCalled();
    });

    it('counts material recorded before the loop into the first pass take offset', async () => {
        // Recording began at beat 1 with the loop at [2,6): the first pass's
        // [2,6) material sits one beat into the buffer, after the run-up.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 1 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        takeLaneStoreState.value = {
            lanes: [
                {
                    trackId: 'rec-1',
                    takes: [{ id: 'take-initial', clipId: 'clip-rec-1', name: 'Take 1', startBeat: 1, endBeat: 1 }],
                },
            ],
        };
        transportStoreState.value = playingState({
            playheadPosition: 5.9,
            isLooping: true,
            loopStart: 2,
            loopEnd: 6,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 2',
            startBeat: 2,
            endBeat: 6,
            sourceOffsetBeats: 1,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
    });

    it('clamps the first pass offset to the clip origin when recording began mid-loop', async () => {
        // The transport started recording two beats into loop [0,4): pass 1's
        // [0,4) span only exists from beat 2, so its take reads from the clip
        // origin — a negative offset would name PCM before the buffer.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 2 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        takeLaneStoreState.value = {
            lanes: [
                {
                    trackId: 'rec-1',
                    takes: [{ id: 'take-initial', clipId: 'clip-rec-1', name: 'Take 1', startBeat: 2, endBeat: 2 }],
                },
            ],
        };
        transportStoreState.value = playingState({
            playheadPosition: 3.9,
            isLooping: true,
            loopStart: 0,
            loopEnd: 4,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 2',
            startBeat: 0,
            endBeat: 4,
            sourceOffsetBeats: 0,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
    });

    it('offsets pass two past the short first pass when recording began mid-loop', async () => {
        // Recording armed at beat 12 inside loop [8,16): pass 1 spans media
        // [0,4) (loopEnd - record start), so pass 2 begins at media 4 — not at
        // one full loop length, which would name pass 3's opening.
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 12 }],
                }),
            ],
        };
        activeRecordingRefState.current = ['clip-rec-1'];
        takeLaneStoreState.value = {
            lanes: [
                {
                    trackId: 'rec-1',
                    takes: [
                        { id: 'take-initial', clipId: 'clip-rec-1', name: 'Take 1', startBeat: 12, endBeat: 12 },
                        {
                            id: 'take-wrapped',
                            clipId: 'clip-rec-1',
                            name: 'Take 2',
                            startBeat: 8,
                            endBeat: 16,
                            sourceOffsetBeats: 0,
                        },
                    ],
                },
            ],
        };
        transportStoreState.value = playingState({
            playheadPosition: 15.9,
            isLooping: true,
            loopStart: 8,
            loopEnd: 16,
            isRecording: true,
        });
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        ctxTime.now = 0.2;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        await runSchedulerTick(worker);

        expect(arrangementMocks.stageRecordingTake).toHaveBeenCalledWith({
            trackId: 'rec-1',
            clipId: 'clip-rec-1',
            name: 'Take 3',
            startBeat: 8,
            endBeat: 16,
            sourceOffsetBeats: 4,
            passEndContextSeconds: expect.closeTo(0.15, 10),
        });
    });

    it('stops playback when a follow action requests a stop', async () => {
        const onStop = vi.fn();
        schedulerSession.onStopRequested = onStop;
        transportStoreState.value = playingState();
        evaluateFollowActionsMock.mockReturnValueOnce({ jumpToPosition: null, shouldStop: true });
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(onStop).toHaveBeenCalledTimes(1);
        // Nothing past the stop is scheduled.
        expect(vi.mocked(scheduleMetronome)).not.toHaveBeenCalled();
    });

    it('jumps to the follow-action position and panics the yeast runtime on a discontinuity', async () => {
        transportStoreState.value = playingState();
        evaluateFollowActionsMock.mockReturnValueOnce({ jumpToPosition: 16, shouldStop: false });
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(schedulerSession.accumulatedPosition).toBe(16);
        expect(vi.mocked(panicYeastRuntime)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(resetMetronomeBeat)).toHaveBeenCalledWith(16);
    });

    it('aborts the tick after a rack discontinuity when the scheduler generation is stale', async () => {
        transportStoreState.value = playingState();
        evaluateFollowActionsMock.mockReturnValueOnce({ jumpToPosition: 16, shouldStop: false });
        // panicYeastRuntime flips the generation stale; the post-await isCurrent
        // guard must abort before scheduling.
        vi.mocked(panicYeastRuntime).mockImplementationOnce(async () => {
            schedulerSession.generation += 1;
        });
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMetronome)).not.toHaveBeenCalled();
    });

    it('starts punch-in recording when the playhead crosses punchInBeat with armed audio tracks', async () => {
        const readCaptureStart = vi.fn<Parameters<PunchCaptureClockRegistration>[0]>(() => ({ status: 'pending' }));
        audioEngineMocks.startAudioRecording.mockImplementationOnce(
            (_trackId, _terminal, _inputId, registerCaptureClock) => {
                if (!registerCaptureClock) {
                    throw new Error('expected punch recording to register its producer capture clock');
                }
                registerCaptureClock(readCaptureStart);
                return Promise.resolve(true);
            }
        );
        trackStoreState.value = {
            tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', inputId: 'dev-punch', clips: [] })],
        };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        startPlayheadScheduler();
        // Advance the playhead past punchInBeat 0 (0.1s @ 120bpm = 0.2 beats).
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await vi.waitFor(() => {
            expect(audioEngineMocks.startAudioRecording).toHaveBeenCalledTimes(1);
            expect(schedulerSession.tickInFlight).toBe(false);
        });

        expect(arrangementMocks.startRecording).toHaveBeenCalledTimes(1);
        expect(audioEngineMocks.startAudioRecording).toHaveBeenCalledWith(
            'rec-1',
            expect.any(Function),
            'dev-punch',
            expect.any(Function)
        );
        expect(schedulerSession.punchRecordingActive).toBe(true);
        expect(readCaptureStart).not.toHaveBeenCalled();

        ctxTime.now = 0.2;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        expect(readCaptureStart).toHaveBeenCalledTimes(1);
        readCaptureStart.mockReturnValueOnce({
            status: 'captured',
            contextSeconds: 0.15,
            capturedThroughContextSeconds: ctxTime.now,
        });
        ctxTime.now = 0.3;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        expect(readCaptureStart).toHaveBeenCalledTimes(2);
        ctxTime.now = 0.4;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        expect(readCaptureStart).toHaveBeenCalledTimes(2);
        recordingLifecycle.endRecording();
    });

    // The crossing is only detected once the playhead is at or past punchInBeat,
    // so the tick that opens the recording already sits inside the region. The
    // clip belongs at the punch point, not at the tick — and least of all at the
    // transport store's playhead, which has not moved since playback started.
    it('anchors the punched clip at punchInBeat when the tick lands past it', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 15.9,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        startPlayheadScheduler();
        // 0.1s at 120bpm = 0.2 beats: 15.9 → 16.1, one tick past punchInBeat 16.
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(schedulerSession.accumulatedPosition).toBeGreaterThan(16);
        expectPunchAdmission(16, 0.05, 4.05);
    });

    // Rolling in from inside the region is the other half of that anchor. Here
    // nothing was captured between punchInBeat and the entry beat, so anchoring
    // at punchInBeat would displace the take backwards by the whole distance
    // already covered and leave the tail of the clip silent.
    it('anchors the punched clip at the entry beat when playback starts inside the region', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 20,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        startPlayheadScheduler();
        // The transport is already 4 beats inside [16, 24); the first tick opens
        // the recording at 20, where capture actually begins.
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(arrangementMocks.startRecording).toHaveBeenCalledTimes(1);
        expectPunchAdmission(20, 0, 2);
        expect(arrangementMocks.startRecording).not.toHaveBeenCalledWith(16);
    });

    // Past the region there is nothing left to punch. Without an upper bound the
    // same tick satisfies punch-in and punch-out, stamping a full-width clip and
    // take across the region that captured nothing.
    it('does not punch in when playback starts past the punch region', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 30,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(arrangementMocks.startRecording).not.toHaveBeenCalled();
        expect(audioEngineMocks.startAudioRecording).not.toHaveBeenCalled();
        expect(arrangementMocks.stopRecording).not.toHaveBeenCalled();
        expect(schedulerSession.punchRecordingActive).toBe(false);
    });

    // A frozen track plays only its buffer and never starts a take, so a
    // punch-in with only a frozen track armed must not engage a recording that
    // captures nothing.
    it('does not punch in when the only armed track is frozen', async () => {
        trackStoreState.value = {
            tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'midi', frozen: true, clips: [] })],
        };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

        expect(arrangementMocks.startRecording).not.toHaveBeenCalled();
        expect(arrangementMocks.updateTransportState).not.toHaveBeenCalledWith({ isRecording: true });
        expect(schedulerSession.punchRecordingActive).toBe(false);
    });

    // A frozen armed audio track beside the track that opens the punch is no
    // take target, so it must not ask for the input: an input failure there
    // would report the whole punch as discarded.
    it('captures no input for a frozen armed audio track beside an unfrozen armed MIDI punch', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({ id: 'midi-1', armed: true, kind: 'midi', clips: [] }),
                recordingTrack({ id: 'audio-frozen', armed: true, kind: 'audio', frozen: true, clips: [] }),
            ],
        };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'midi-1', id: 'clip-midi-1', startBeat: 0 }]);
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => {
            expect(arrangementMocks.startRecording).toHaveBeenCalledTimes(1);
            expect(schedulerSession.tickInFlight).toBe(false);
        });

        expect(audioEngineMocks.startAudioRecording).not.toHaveBeenCalled();
    });

    // The punched clip is anchored on the punch point, so a note played on the
    // punch downbeat has no room to move earlier unless the clip carries a media
    // lead-in. midiOffsetBeats supplies it: the media origin sits at
    // `startBeat - midiOffsetBeats`, leaving the clip start on the punch point.
    it('gives a punched MIDI clip a media lead-in the size of the round-trip latency', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'midi', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 15.9,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        // 0.005 + 0.015 context + 0.010 track = 0.030s; at 120bpm that is 0.06
        // beats of compensation the recorded notes have to be able to express.
        ctxLatency.base = 0.005;
        ctxLatency.output = 0.015;
        audioEngineMocks.getMixLatencySeconds.mockImplementation(() => 0.01);
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expectPunchAdmission(16, 0.05, 4.05);
        expect(arrangementMocks.updateClip).toHaveBeenCalledWith('clip-rec-1', expect.any(Function));
        const [, updater] = arrangementMocks.updateClip.mock.calls.at(-1) as unknown as [
            string,
            (clip: Record<string, unknown>) => Record<string, unknown>,
        ];
        const updated = updater({ id: 'clip-rec-1', startBeat: 16, endBeat: 24 });
        expect(updated.midiOffsetBeats).toBeCloseTo(0.06, 6);
        // The clip still begins on the punch point; only its media origin moved.
        expect(updated.startBeat).toBe(16);
        // Media origin = startBeat - midiOffsetBeats, so a note struck inside the
        // compensation window resolves to a positive clip-relative beat instead
        // of clamping to 0 the way an origin exactly on the anchor forces.
        const mediaOrigin = 16 - (updated.midiOffsetBeats as number);
        expect(Math.max(0, 16.03 - 0.06 - mediaOrigin)).toBeCloseTo(0.03, 6);
    });

    it('leaves a punched audio clip without a MIDI lead-in', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 15.9,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        ctxLatency.base = 0.005;
        ctxLatency.output = 0.015;
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(arrangementMocks.updateClip).not.toHaveBeenCalled();
    });

    it('routes the punch-in recording buffer through cacheAudioBuffer + commitRecording', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        const recClip = { trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 };
        arrangementMocks.startRecording.mockReturnValueOnce([recClip]);
        let capturedOnTerminal: PunchTerminal | null = null;
        const completed = completedPunchResult();
        audioEngineMocks.startAudioRecording.mockImplementationOnce((_trackId: string, onTerminal: PunchTerminal) => {
            capturedOnTerminal = onTerminal;
            return Promise.resolve(true);
        });
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

        // Drive the recorded-buffer callback the engine invokes.
        expect(capturedOnTerminal).not.toBeNull();
        capturedOnTerminal!(completed);
        expect(audioEngineMocks.cacheAudioBuffer).toHaveBeenCalledWith({
            buffer: { duration: 1 },
            bufferId: expect.any(String),
        });
        expect(arrangementMocks.commitRecording).toHaveBeenCalledWith(
            {
                trackId: 'rec-1',
                id: 'clip-rec-1',
                startBeat: 0,
                audioBufferId: expect.any(String),
            },
            {
                provisionalStartBeat: 0,
                mediaOriginSeconds: 0.1,
                sourceContextOriginSeconds: 0.1,
                sourceDurationSeconds: completed.buffer.duration,
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(arrangementMocks.commitRecording.mock.calls[0]?.[2]?.shouldExecute?.()).toBe(true);
        // A delivered take is kept: no retirement and no failure notice.
        expect(arrangementMocks.discardRecording).not.toHaveBeenCalled();
        expect(notifyUserMock).not.toHaveBeenCalled();
    });

    it('captures mix latency and mapped clock before recorder admission can await', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] }),
                recordingTrack({ id: 'rec-2', armed: true, kind: 'audio', clips: [] }),
            ],
        };
        transportStoreState.value = playingState({
            playheadPosition: 9.95,
            punchInEnabled: true,
            punchInBeat: 10,
            punchOutBeat: 14,
        });
        tempoMapStoreState.value = {
            changes: [
                { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slower', beat: 8, tempo: 60, curve: 'instant' },
            ],
        };
        ctxTime.now = 50;
        ctxLatency.base = 0.01;
        ctxLatency.output = 0.02;
        audioEngineMocks.getCompensationDelay.mockImplementation((...args: unknown[]) =>
            args[0] === 'rec-1' ? 0.03 : 0
        );
        audioEngineMocks.getMixLatencySeconds.mockReturnValue(0.07);
        arrangementMocks.startRecording.mockReturnValueOnce([
            { trackId: 'rec-1', id: 'clip-rec-1', startBeat: 10 },
            { trackId: 'rec-2', id: 'clip-rec-2', startBeat: 10 },
        ]);
        const terminals = new Map<string, PunchTerminal>();
        let admit!: (started: boolean) => void;
        const readiness = new Promise<boolean>((resolve) => {
            admit = resolve;
        });
        audioEngineMocks.startAudioRecording.mockImplementation((trackId, terminal) => {
            terminals.set(trackId, terminal);
            return readiness;
        });
        startPlayheadScheduler();
        ctxTime.now = 50.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        expect(terminals.size).toBe(2);
        expect(playheadClockRef.beat).toBeCloseTo(10.05, 10);
        expect(playheadClockRef.audioTimeSeconds).toBe(50.1);
        expect(transportStoreState.value?.playheadPosition).toBe(9.95);

        // Admission and completion arrive after a different transport clock,
        // map, and latency. Sample zero is later than admission by 0.125 s.
        ctxTime.now = 900;
        ctxLatency.base = 0.8;
        audioEngineMocks.getCompensationDelay.mockReturnValue(0.9);
        audioEngineMocks.getMixLatencySeconds.mockReturnValue(0.9);
        playheadClockRef.beat = 0;
        playheadClockRef.audioTimeSeconds = 0;
        tempoMapStoreState.value = { changes: [] };
        admit(true);
        const completed = completedPunchResult(2410800);
        terminals.get('rec-1')!(completed);
        terminals.get('rec-2')!(completed);
        await recordingLifecycle.waitForCommits();
        expect(arrangementMocks.commitRecording).toHaveBeenCalledTimes(2);
        expect(arrangementMocks.commitRecording).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ id: 'clip-rec-1' }),
            {
                provisionalStartBeat: 10,
                mediaOriginSeconds: expect.closeTo(6.075, 10),
                sourceContextOriginSeconds: expect.closeTo(50.125, 10),
                sourceDurationSeconds: completed.buffer.duration,
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(arrangementMocks.commitRecording).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ id: 'clip-rec-2' }),
            {
                provisionalStartBeat: 10,
                mediaOriginSeconds: expect.closeTo(6.075, 10),
                sourceContextOriginSeconds: expect.closeTo(50.125, 10),
                sourceDurationSeconds: completed.buffer.duration,
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(arrangementMocks.commitRecording.mock.calls[0]?.[2]?.shouldExecute?.()).toBe(true);
        expect(arrangementMocks.commitRecording.mock.calls[1]?.[2]?.shouldExecute?.()).toBe(true);
    });

    it('uses session mix latency for MIDI punch lead-in and ignores per-track playback delay', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-midi', armed: true, kind: 'midi', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 15.9,
            punchInEnabled: true,
            punchInBeat: 16,
            punchOutBeat: 24,
        });
        ctxLatency.base = 0.005;
        ctxLatency.output = 0.015;
        // Armed latent track has 0 playback delay, while mix latency is 0.025 s.
        // Total = 0.045 s -> 0.09 beats at 120 BPM.
        audioEngineMocks.getCompensationDelay.mockReturnValue(0);
        audioEngineMocks.getMixLatencySeconds.mockReturnValue(0.025);
        arrangementMocks.startRecording.mockReturnValueOnce([
            { trackId: 'rec-midi', id: 'clip-rec-midi', startBeat: 16 },
        ]);

        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(arrangementMocks.updateClip).toHaveBeenCalled());

        const [, updater] = arrangementMocks.updateClip.mock.calls.at(-1) as unknown as [
            string,
            (clip: Record<string, unknown>) => Record<string, unknown>,
        ];
        const updated = updater({ id: 'clip-rec-midi', startBeat: 16, endBeat: 24 });
        expect(updated.midiOffsetBeats).toBeCloseTo(0.09, 6);
    });

    it('retires the punched take and tells the user when the recording commit fails', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        arrangementMocks.commitRecording.mockImplementationOnce(() => Promise.reject(new Error('commit refused')));
        let capturedOnTerminal: PunchTerminal | null = null;
        audioEngineMocks.startAudioRecording.mockImplementationOnce((_trackId: string, onTerminal: PunchTerminal) => {
            capturedOnTerminal = onTerminal;
            return Promise.resolve(true);
        });
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

        capturedOnTerminal!(completedPunchResult());
        await recordingLifecycle.waitForCommits();

        // A commit that never landed leaves no visible take no entry owns, and
        // says so the way the punch capture-failure sibling does.
        expect(arrangementMocks.discardRecording).toHaveBeenCalledWith('clip-rec-1');
        expect(notifyUserMock).toHaveBeenCalledWith(
            'Punch-in recording failed — the take was discarded. Try recording again.',
            'error'
        );
    });

    it('commits the punched clip at its finalized span, not the pre-finalization anchor', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0, endBeat: 0 }],
                }),
            ],
        };
        transportStoreState.value = playingState({ punchInEnabled: true, punchInBeat: 0, punchOutBeat: 8 });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        const completed = { ...completedPunchResult(), buffer: { duration: 4 } };
        // The real finalizer writes the punch-out end onto the live clip before
        // it returns; the mock does the same so the commit can observe it.
        arrangementMocks.stopRecording.mockImplementationOnce((atBeat?: number) => {
            const tracks = trackStoreState.value?.tracks as { clips: { endBeat: number }[] }[] | undefined;
            const clip = tracks?.[0]?.clips[0];
            if (clip && typeof atBeat === 'number') {
                clip.endBeat = atBeat;
            }
            return Promise.resolve('closed');
        });
        let capturedOnTerminal: PunchTerminal | null = null;
        audioEngineMocks.startAudioRecording.mockImplementationOnce((_trackId, onTerminal, _inputId, register) => {
            capturedOnTerminal = onTerminal;
            register?.(() => ({ status: 'captured', contextSeconds: 0.1, capturedThroughContextSeconds: ctxTime.now }));
            return Promise.resolve(true);
        });
        // The punch-out flush runs the capture terminal exactly where the real
        // one does — before the finalizer in the pre-fix order.
        audioEngineMocks.stopAudioRecording.mockImplementationOnce(() => {
            capturedOnTerminal?.(completed);
            return Promise.resolve();
        });

        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        expect(capturedOnTerminal).not.toBeNull();

        // Roll to the punch-out point and cross it.
        ctxTime.now = 4.1;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

        // Zero-length payloads here mean the entry captured the pre-finalization
        // anchor and can overwrite the span the finalizer owns.
        expect(arrangementMocks.commitRecording).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'clip-rec-1',
                endBeat: 8,
            }),
            {
                provisionalStartBeat: 0,
                mediaOriginSeconds: 0.1,
                sourceContextOriginSeconds: 0.1,
                sourceDurationSeconds: completed.buffer.duration,
            },
            { shouldExecute: expect.any(Function) }
        );
        expect(arrangementMocks.commitRecording.mock.calls[0]?.[2]?.shouldExecute?.()).toBe(true);
    });

    it('owns the punched commit on the recording lifecycle so a stop can await it', async () => {
        trackStoreState.value = {
            tracks: [
                recordingTrack({
                    id: 'rec-1',
                    armed: true,
                    kind: 'audio',
                    clips: [{ id: 'clip-rec-1', startBeat: 0, endBeat: 0 }],
                }),
            ],
        };
        transportStoreState.value = playingState({ punchInEnabled: true, punchInBeat: 0, punchOutBeat: 8 });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        let capturedOnTerminal: PunchTerminal | null = null;
        audioEngineMocks.startAudioRecording.mockImplementationOnce((_trackId: string, onTerminal: PunchTerminal) => {
            capturedOnTerminal = onTerminal;
            return Promise.resolve(true);
        });

        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));

        let release!: () => void;
        arrangementMocks.commitRecording.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                })
        );
        capturedOnTerminal!(completedPunchResult());

        // The scheduler never blocks on the commit, but it must register it so a
        // user-facing stop can wait for the entry.
        let settled = false;
        const waiting = recordingLifecycle.waitForCommits().then(() => {
            settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        release();
        await waiting;
    });

    it('registers the automatic punch-out finalizer on the lifecycle without blocking the tick', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 7.9,
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        publishPunchInput();
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'punch-take', startBeat: 7.9 }]);
        // A punch take is open and owns the root, so the finalizer registers
        // its commit on the lifecycle. The finalizer's own promise is pending:
        // the tick must still complete, and the promise must be owned so a
        // user-facing stop can await it.
        let release!: () => void;
        arrangementMocks.stopRecording.mockImplementationOnce(
            () =>
                new Promise<'closed'>((resolve) => {
                    release = () => resolve('closed');
                })
        );

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(arrangementMocks.startRecording).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        ctxTime.now = 0.2;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));

        // The tick crossed punch-out and cleared the flag without awaiting.
        expect(schedulerSession.punchRecordingActive).toBe(false);

        let settled = false;
        const waiting = recordingLifecycle.waitForCommits().then(() => {
            settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        release();
        await waiting;
        activeRecordingRefState.current = [];
    });

    it('does not cache or update a punched clip for a failed recording result', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        arrangementMocks.startRecording.mockReturnValueOnce([{ trackId: 'rec-1', id: 'clip-rec-1', startBeat: 0 }]);
        let capturedOnTerminal: PunchTerminal | null = null;
        audioEngineMocks.startAudioRecording.mockImplementationOnce((_trackId: string, onTerminal: PunchTerminal) => {
            capturedOnTerminal = onTerminal;
            return Promise.resolve(true);
        });
        startPlayheadScheduler();
        ctxTime.now = 0.1;
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(capturedOnTerminal).not.toBeNull();
        capturedOnTerminal!({ kind: 'failed', reason: 'worker-crash' });
        // The failure is surfaced instead of swallowed and the empty
        // provisional clip is retired from the arrangement.
        expect(notifyUserMock).toHaveBeenCalledWith(expect.stringContaining('Punch-in recording failed'), 'error');
        expect(arrangementMocks.discardRecording).toHaveBeenCalledWith('clip-rec-1');
        expect(audioEngineMocks.cacheAudioBuffer).not.toHaveBeenCalled();
        expect(arrangementMocks.updateClip).not.toHaveBeenCalled();
    });

    it('stops punch-out recording and clears the flag once the playhead crosses punchOutBeat', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 7.9,
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        publishPunchInput();
        ctxTime.now = 0.1;
        startPlayheadScheduler();
        // 0.1 s tick at 120bpm = 0.2 beats → from 7.9 to 8.1, crossing punchOut 8.
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(arrangementMocks.startRecording).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        ctxTime.now = 0.2;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(audioEngineMocks.stopAudioRecording).toHaveBeenCalledTimes(1);
        expect(arrangementMocks.stopRecording).toHaveBeenCalledTimes(1);
        // The tick overshoots to 8.1; the take ends at the punch-out point.
        expect(schedulerSession.accumulatedPosition).toBeGreaterThan(8);
        expect(arrangementMocks.stopRecording).toHaveBeenCalledWith(
            8,
            expect.objectContaining({
                contextSeconds: expect.closeTo(0.15, 10),
                midiPosition: { beat: 8, passIndex: 0 },
            })
        );
        const ending = arrangementMocks.stopRecording.mock.calls[0]?.[1];
        expect(ending?.contextSeconds).toBeCloseTo(0.15, 10);
        expect(ending?.beatAtContextSeconds(0.3)).toBeCloseTo(8.3, 10);
        expect(schedulerSession.punchRecordingActive).toBe(false);
    });

    it('ignores non-tick and malformed tick worker messages', async () => {
        transportStoreState.value = playingState();
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        const receivedAtMs = performance.timeOrigin + performance.now();
        worker.onmessage?.({ data: { type: 'other' } });
        worker.onmessage?.({
            data: { type: 'tick', generation: schedulerSession.generation, scheduledAtMs: 1, sentAtMs: 2 },
        });
        worker.onmessage?.({
            data: { type: 'tick', generation: schedulerSession.generation, sequence: 1, scheduledAtMs: 2, sentAtMs: 1 },
        });
        worker.onmessage?.({
            data: {
                type: 'tick',
                generation: schedulerSession.generation,
                sequence: Number.MAX_SAFE_INTEGER + 1,
                scheduledAtMs: receivedAtMs - 2,
                sentAtMs: receivedAtMs - 1,
            },
        });
        worker.onmessage?.({
            data: {
                type: 'tick',
                generation: schedulerSession.generation,
                sequence: 1,
                scheduledAtMs: receivedAtMs + 4,
                sentAtMs: receivedAtMs + 5,
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(0);
        expect(vi.mocked(scheduleMetronome)).not.toHaveBeenCalled();
    });

    it('ignores a queued tick from a retired scheduler generation', async () => {
        transportStoreState.value = playingState();
        startPlayheadScheduler();
        const retiredWorker = schedulerSession.worker as unknown as SchedulerWorkerHarness;

        disposePlayheadScheduler();
        startPlayheadScheduler();
        const activeWorker = schedulerSession.worker as unknown as SchedulerWorkerHarness;

        emitSchedulerTick(retiredWorker);
        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(0);

        emitSchedulerTick(activeWorker);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(1);
        expect(vi.mocked(scheduleMetronome)).toHaveBeenCalledTimes(1);
    });

    it('rebinds a reused worker and clears a retired in-flight tick on restart', async () => {
        transportStoreState.value = playingState();
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as SchedulerWorkerHarness;
        const retiredHandler = worker.onmessage;
        const retiredGeneration = schedulerSession.generation;
        schedulerSession.tickInFlight = true;

        startPlayheadScheduler();

        expect(schedulerSession.worker).toBe(worker);
        expect(worker.onmessage).not.toBe(retiredHandler);
        expect(schedulerSession.tickInFlight).toBe(false);
        emitSchedulerTick(worker, retiredGeneration);
        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(0);
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(schedulerTimingDiagnostics.snapshot().messagesReceived).toBe(1);
        expect(vi.mocked(scheduleMetronome)).toHaveBeenCalledTimes(1);
    });

    it('aborts after scheduleMidiNotes when the scheduler generation goes stale', async () => {
        transportStoreState.value = playingState();
        // scheduleMidiNotes flips the generation stale; the post-await isCurrent
        // guard must abort before scheduleAudioClips.
        vi.mocked(scheduleMidiNotes).mockImplementationOnce(async () => {
            schedulerSession.generation += 1;
        });
        ctxTime.now = 0.1;

        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMidiNotes)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleAudioClips)).not.toHaveBeenCalled();
    });

    it('aborts after punch-out when the scheduler generation goes stale', async () => {
        trackStoreState.value = { tracks: [recordingTrack({ id: 'rec-1', armed: true, kind: 'audio', clips: [] })] };
        transportStoreState.value = playingState({
            playheadPosition: 7.9,
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 8,
        });
        publishPunchInput();
        // stopAudioRecording flips generation stale; the post-await isCurrent
        // guard must abort before scheduling anything.
        audioEngineMocks.stopAudioRecording.mockImplementationOnce(async () => {
            schedulerSession.generation += 1;
        });
        startPlayheadScheduler();
        const worker = schedulerSession.worker as unknown as {
            onmessage: ((event: { data: unknown }) => void) | null;
        };
        emitSchedulerTick(worker);
        await vi.waitFor(() => expect(arrangementMocks.startRecording).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
        vi.mocked(scheduleMetronome).mockClear();
        ctxTime.now = 0.2;
        emitSchedulerTick(worker);
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(vi.mocked(scheduleMetronome)).not.toHaveBeenCalled();
    });
});
