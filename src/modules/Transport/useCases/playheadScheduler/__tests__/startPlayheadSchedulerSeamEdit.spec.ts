import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef, type Track } from '#/modules/Arrangement/stores';
import { startRecording, stopRecording, stageRecordingTake } from '#/modules/Arrangement/useCases';
import { stopAllScheduled } from '#/modules/AudioEngine/useCases';

import { holdSynthVoice } from '../../../__tests__/holdSynthVoice';
import { BEAT_EPSILON } from '../../../models/TempoMap';
import { defaultTransportState } from '../../../models/TransportState';
import { forgetStoredControllerEngagements } from '../../../services/storedControllerEngagement';
import { metronomeSchedulingState } from '../../scheduling/metronomeSchedulingState';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { schedulerTimingDiagnostics } from '../schedulerTimingDiagnostics';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

/**
 * Seam coverage for the playhead scheduler, driven through the REAL
 * `scheduleMidiNotes` (the sibling `startPlayheadScheduler.spec.ts` mocks it, so
 * it can only observe that scheduling was requested, never what came out).
 * Everything below the note dispatch is stubbed, so `scheduleNote` is the
 * observation point: every assertion here is about a note the engine was
 * actually told to play, at the audio-clock time it was told to play it.
 */

const transportStoreState: { value: typeof defaultTransportState | null } = { value: null };
const tempoMapStoreState: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
const trackStoreState: { value: { tracks: unknown[] } | null } = { value: { tracks: [] } };
const midiStoreState: {
    value: {
        notesByClipId: Record<string, unknown[]>;
        ccByClipId?: Record<string, unknown[]>;
        probabilitySeed: number;
    } | null;
} = { value: null };
const ctxTime = { now: 0 };

const audioContextStub = {
    sampleRate: 48000,
    get currentTime() {
        return ctxTime.now;
    },
    createGain: () => ({ connect: () => {} }),
};

const trackStripStub = {
    gainNode: {},
    deviceNodes: [] as unknown[],
    preFaderTap: { connect: () => {} },
};

vi.mock('#/modules/CrdtDocument/useCases', () => ({ captureProjectRootIdentity: () => 'scheduler-fixture-root' }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        getCrdtDoc: actual.getCrdtDoc,
        captureProjectRootIdentity: vi.fn<typeof import('#/modules/CrdtDocument/useCases').captureProjectRootIdentity>(
            () => 'root-identity'
        ),
    };
});
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        findActiveVcaTrack: vi.fn(),
        getHeldClips: actual.getHeldClips,
        sanitizeTrackSnapshot: actual.sanitizeTrackSnapshot,
        readSoloWithheldPadTrackIds: () => new Set<string>(),
        readSoloPadWithholding: () => ({
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
        }),
        isFrozenTrackRefusingRecording: actual.isFrozenTrackRefusingRecording,
        addWarpMarker: actual.addWarpMarker,
        readMusicalRange: actual.readMusicalRange,
        readMusicalRangeInputs: actual.readMusicalRangeInputs,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
        deriveEffectiveAudibility: actual.deriveEffectiveAudibility,
        deriveVcaMultiplier: actual.deriveVcaMultiplier,
        getGainEnvelopeSeries: actual.getGainEnvelopeSeries,
        getStoredWarpState: actual.getStoredWarpState,
        getWarpState: actual.getWarpState,
        setWarpState: actual.setWarpState,
        shouldCreateLiveTrackStrip: actual.shouldCreateLiveTrackStrip,
        soloModeStore: actual.soloModeStore,
        adjustmentLayerStore: { value: null },
        gainEnvelopeStore: { value: null },
        getTrackEligibility: vi.fn(() => ({ acceptsRecording: true })),
        markerStore: { value: null },
        vcaGroupStore: { value: null },
        warpStateStore: { value: null },

        trackStore: {
            get value() {
                return trackStoreState.value;
            },
        },
        takeLaneStore: { value: { lanes: [] } },
        // Punch cases model the recording refs' admission and synchronous closure.
        activeRecordingRef: { current: [] },
        // Pulled in transitively: the scheduler reaches Levain's param bridge, whose
        // dependency bundle destructures these off this barrel at module scope. A
        // factory that omits them fails the whole file at import, not at a test.
        persistDeviceParam: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return midiStoreState.value;
        },
    },
}));
vi.mock('../../../stores/transportStore', () => ({
    transportStore: {
        get value() {
            return transportStoreState.value;
        },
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
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] } },
}));
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('#/modules/Automation/stores', () => ({
    modulationStore: { value: null },
    automationStore: { value: null },
}));
/**
 * First observation point: one call per tick carrying the published beat, so
 * the whole run's published clock can be replayed and range-checked.
 */
const applyModulationSpy = vi.hoisted(() => vi.fn<(beat: number) => void>());
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        buildOfflineModulatorPlans: actual.buildOfflineModulatorPlans,
        clearAppliedModulationValues: actual.clearAppliedModulationValues,
        getAutomationLaneCeiling: actual.getAutomationLaneCeiling,
        startAutomationRecording: vi.fn(),
        applyModulation: applyModulationSpy,
        applyModulationToEngine: vi.fn(),
        getAutomationValueAtBeat: vi.fn(() => null),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('#/modules/Arrangement/useCases', () => ({
    acceptsExternalPluginAutomationParameter: vi.fn(),
    clampDeviceParameterValue: vi.fn(),
    clampExternalPluginAutomationValue: vi.fn(),
    getAutomationDeviceDescriptor: vi.fn(),
    isDeviceParameterAutomatable: vi.fn(),
    // This component fixture owns audio capture only; no Arrangement publication or MIDI target exists.
    captureRecordingCommitRetirement: () => () => {},
    hasAutomaticRecordingMidiCapture: () => false,
    takeOwnsRecordingRoot: vi.fn(() => true),
    prepareRecoveredRecording: vi.fn(),
    admitRecordingCaptureClock: vi.fn(),
    discardRecording: vi.fn(),
    startRecording: vi.fn(() => []),
    stopRecording: vi.fn(),
    addTakeLane: vi.fn(),
    addTake: vi.fn(),
    stageRecordingTake: vi.fn(),
    observeRecordingPassEntry: vi.fn(),
    commitRecording: vi.fn(),
    updateClip: vi.fn(),
    resolveClipsWithComping: (_trackId: string, clips: { startBeat: number; endBeat: number }[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        })),
    getSynthParamsForTrack: () => ({}),
}));
const scheduleClickSpy = vi.hoisted(() => vi.fn<(time: number, isAccent: boolean, volume: number) => void>());
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        builtinSynthVoice: { read: () => synthVoices },
        ensureCachedAudioBuffersDurable: vi.fn(),
        openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
        createNativeRecordingCaptureClock: () => ({ last: null, read: () => ({ carrier: 'browser' as const }) }),
        analyzePitchForClip: vi.fn(),
        ensureBusStrip: vi.fn(),
        getEngineState: vi.fn(),
        removeSend: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        wireSidechainRoute: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        getAudioContext: () => audioContextStub,
        getCurrentTime: () => ctxTime.now,
        scheduleClick: scheduleClickSpy,
        getCompensationDelay: () => 0,
        getMixLatencySeconds: () => 0,
        prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
        armPreparedAudioRecordingStart: vi.fn(() => true),
        releasePreparedAudioRecording: vi.fn(),
        getDefaultBendRangeSemitones: () => 48,
        getNoteExpressionDimensions: () => [],
        getDrumKitByIndex: () => null,
        ensureTrackStrip: () => trackStripStub,
        getTrackStrip: () => trackStripStub,
        applyNoteExpression: vi.fn(),
        startNoteExpression: vi.fn(),
        advanceNoteExpression: vi.fn(),
        relocateNoteExpression: vi.fn(),
        registerScheduledSource: vi.fn(),
        scheduleFaustNote: vi.fn(),
        AudioEngineToken: {
            get context() {
                return audioContextStub;
            },
            setTransportInfo: vi.fn(),
        },
        readAudioEngine: () => ({
            get context() {
                return audioContextStub;
            },
            setTransportInfo: vi.fn(),
        }),
        stopAllScheduled: vi.fn(),
        // A continuously published recorder clock below this scheduler component seam.
        // PCM retention itself is observed by recordingCapturePlacement.integration.
        startAudioRecording: vi.fn<typeof import('#/modules/AudioEngine/useCases').startAudioRecording>(
            async (_track, _terminal, _input, admit) => {
                const sampleZero = Math.round(ctxTime.now * audioContextStub.sampleRate);
                admit?.(() => {
                    const frontier = Math.round(ctxTime.now * audioContextStub.sampleRate);
                    if (frontier <= sampleZero) {
                        return { status: 'pending' };
                    }
                    return {
                        status: 'captured',
                        contextSeconds: sampleZero / audioContextStub.sampleRate,
                        capturedThroughContextSeconds: frontier / audioContextStub.sampleRate,
                    };
                });
                return true;
            }
        ),
        stopAudioRecording: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        refreshSidechainAlignment: vi.fn(),
        scheduleAdjustmentLayers: vi.fn(),
        createBufferSource: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        // No native engine here: the cursor these seams are about follows the
        // scheduler's own integration.
        readNativeEnginePlayheadSeconds: (): number | null => null,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
/**
 * The observation point. Typed to the four arguments the assertions read, so
 * the recorded pitch/time come from the production call rather than a cast.
 */
const scheduleNoteSpy = vi.hoisted(() =>
    vi.fn<(ctx: unknown, destination: unknown, pitch: number, startTime: number, ...rest: unknown[]) => unknown>()
);
// The built-in synth voice this spec's notes sound through, read through the AudioEngine port.
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: () => null,
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: scheduleNoteSpy,
    getSynthParamsFromDevices: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        registerFaustDSP: actual.registerFaustDSP,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        isFaustInstrumentModule: () => false,
    };
});
vi.mock('#/modules/Yeast/useCases', () => ({
    hydrateYeastCrdtProjection: vi.fn(),

    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: () => ({ earlyBeats: 0, lateBeats: 0 }),
}));
vi.mock('../../scheduling/scheduleAudioClips', () => ({ scheduleAudioClips: vi.fn() }));
// scheduleMetronome and resetMetronomeBeat run for real: the seam anchor is
// their window boundary too, and the click dedup they rely on is exactly the
// thing a wider window can defeat.
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(() => new Set<string>()),
}));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
/**
 * Marks the seam tick: the seam branch is the only thing that panics the yeast
 * runtime in these fixtures.
 */
const panicYeastRuntimeSpy = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
vi.mock('../../transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: panicYeastRuntimeSpy }));
vi.mock('../../../repositories/transport/updateTransportState', () => ({ updateTransportState: vi.fn() }));

const evaluateFollowActionsMock = vi.fn<
    (tracks: unknown[], from: number, to: number) => { jumpToPosition: number | null; shouldStop: boolean }
>(() => ({ jumpToPosition: null, shouldStop: false }));
vi.mock('../../evaluateFollowActions', () => ({
    evaluateFollowActions: (...args: unknown[]) => (evaluateFollowActionsMock as (...a: unknown[]) => unknown)(...args),
}));

const TEMPO_BPM = 120;
const BEATS_PER_SECOND = TEMPO_BPM / 60;
/**
 * 0.07 s per tick — deliberately not a divisor of the 2 s loop, so the wrap
 * overshoot is non-zero on every pass. A tick length that divides the loop
 * exactly lands `newPosition` on `loopEnd` and hides the defect behind a zero
 * overshoot.
 */
const TICK_SECONDS = 0.07;
const LOOP_BEATS = 4;
const EDITED_BPM = 60;
const DYING_NOTE_BEAT = 3.95;
const DYING_NOTE_PITCH = 75;

type ScheduledNoteRecord = { pitch: number; time: number; beat: number };

function midiTrack(clips: unknown[]): unknown {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        armed: false,
        parentId: null,
        followChordTrack: false,
        automationMode: 'read',
        devices: [],
        clips,
        freezeState: { status: 'unfrozen', frozenBufferId: null },
    };
}

function midiClip(id: string, startBeat: number, endBeat: number): unknown {
    return {
        id,
        type: 'midi',
        muted: false,
        startBeat,
        endBeat,
        gain: 1,
        loopEnabled: false,
        midiOffsetBeats: 0,
    };
}

function midiNote(id: string, startBeat: number, pitch: number): unknown {
    return { id, startBeat, duration: 0.5, pitch, velocity: 100, probability: 100 };
}

function playingState(overrides: Partial<typeof defaultTransportState> = {}): typeof defaultTransportState {
    return { ...defaultTransportState, isPlaying: true, tempo: TEMPO_BPM, playheadPosition: 0, ...overrides };
}

type SchedulerWorkerHarness = { onmessage: ((event: { data: unknown }) => void) | null };

let schedulerTickSequence = 0;

function emitSchedulerTick(worker: SchedulerWorkerHarness): void {
    schedulerTickSequence++;
    const receivedAtMs = performance.timeOrigin + performance.now();
    worker.onmessage?.({
        data: {
            type: 'tick',
            generation: schedulerSession.generation,
            sequence: schedulerTickSequence,
            scheduledAtMs: receivedAtMs - 2,
            sentAtMs: receivedAtMs,
        },
    });
}

async function runTick(worker: SchedulerWorkerHarness, seconds = TICK_SECONDS): Promise<void> {
    ctxTime.now += seconds;
    const generation = schedulerSession.generation;
    const settled = schedulerTimingDiagnostics.snapshot().ticksSettled;
    emitSchedulerTick(worker);
    await vi.waitFor(
        () => {
            expect(schedulerSession.generation).toBe(generation);
            expect(schedulerTimingDiagnostics.snapshot().ticksSettled).toBe(settled + 1);
        },
        { interval: 1 }
    );
    expect(logger.error).not.toHaveBeenCalled();
}

function schedulerWorker(): SchedulerWorkerHarness {
    return schedulerSession.worker as unknown as SchedulerWorkerHarness;
}

beforeEach(() => {
    fillTransportRegisteredPorts();
});

describe('startPlayheadScheduler seam vs mid-playback edit', () => {
    let scheduled: ScheduledNoteRecord[] = [];

    beforeEach(() => {
        vi.clearAllMocks();
        scheduled = [];
        // The engine is told a pitch and an absolute AudioContext time. Recover
        // the musical beat the way the production formula built it, so the
        // assertions below name a beat rather than an opaque timestamp:
        //   time = now + (noteBeat - accumulatedPosition) / beatsPerSecond
        scheduleNoteSpy.mockImplementation((_ctx, _destination, pitch, time) => {
            scheduled.push({
                pitch,
                time,
                beat: schedulerSession.accumulatedPosition + (time - ctxTime.now) * BEATS_PER_SECOND,
            });
            return {};
        });
        evaluateFollowActionsMock.mockImplementation(() => ({ jumpToPosition: null, shouldStop: false }));
        tempoMapStoreState.value = { changes: [] };
        midiStoreState.value = null;
        trackStoreState.value = { tracks: [] };
        // Module-global metronome dedup state; carried between tests otherwise.
        metronomeSchedulingState.lastBeat = -1;
        metronomeSchedulingState.firedClickTimes.clear();
        ctxTime.now = 0;
        schedulerTickSequence = 0;
        disposePlayheadScheduler();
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

    it('replaces the queued loop-start click with the straight-through downbeat', async () => {
        const audibleClicks = new Map<number, boolean[]>();
        const currentFrame = () => Math.round(ctxTime.now * audioContextStub.sampleRate);
        scheduleClickSpy.mockImplementation((time, accent) => {
            const frame = Math.round(time * audioContextStub.sampleRate);
            const accents = audibleClicks.get(frame) ?? [];
            audibleClicks.set(frame, [...accents, accent]);
        });
        vi.mocked(stopAllScheduled).mockImplementation((cutoff) => {
            const cutoffFrame = Math.round((cutoff ?? ctxTime.now) * audioContextStub.sampleRate);
            for (const frame of audibleClicks.keys()) {
                if (cutoff === undefined || frame > cutoffFrame) {
                    audibleClicks.delete(frame);
                }
            }
        });
        const loop = playingState({
            playheadPosition: 2.8,
            isLooping: true,
            loopStart: 1,
            loopEnd: 4,
            metronomeEnabled: true,
        });
        transportStoreState.value = loop;

        try {
            startPlayheadScheduler();
            const worker = schedulerWorker();
            for (let tick = 0; tick < 10; tick++) {
                await runTick(worker, 2400 / audioContextStub.sampleRate);
            }
            await runTick(worker, 1200 / audioContextStub.sampleRate);

            expect(currentFrame()).toBe(25200);
            expect([...audibleClicks]).toEqual([
                [4800, [false]],
                [28800, [false]],
            ]);

            transportStoreState.value = { ...loop, isLooping: false };
            await runTick(worker, 1200 / audioContextStub.sampleRate);

            expect(currentFrame()).toBe(26400);
            expect(stopAllScheduled).toHaveBeenCalledWith(ctxTime.now);
            expect([...audibleClicks]).toEqual([
                [4800, [false]],
                [28800, [true]],
            ]);
        } finally {
            scheduleClickSpy.mockReset();
            vi.mocked(stopAllScheduled).mockReset();
        }
    });

    it.each([false, true])('keeps one click at the edit frame when previously scheduled is %s', async (preposted) => {
        const audibleClicks = new Map<number, boolean[]>();
        scheduleClickSpy.mockImplementation((time, accent) => {
            const frame = Math.round(time * audioContextStub.sampleRate);
            const accents = audibleClicks.get(frame) ?? [];
            audibleClicks.set(frame, [...accents, accent]);
        });
        vi.mocked(stopAllScheduled).mockImplementation((cutoff) => {
            const cutoffFrame = Math.round((cutoff ?? ctxTime.now) * audioContextStub.sampleRate);
            for (const frame of audibleClicks.keys()) {
                if (cutoff === undefined || frame > cutoffFrame) {
                    audibleClicks.delete(frame);
                }
            }
        });
        const loop = playingState({
            playheadPosition: 3,
            isLooping: true,
            loopStart: 1,
            loopEnd: 6,
            metronomeEnabled: preposted,
        });
        transportStoreState.value = loop;

        try {
            startPlayheadScheduler();
            const worker = schedulerWorker();
            for (let tick = 0; tick < 7; tick++) {
                await runTick(worker, 3000 / audioContextStub.sampleRate);
            }
            expect(Math.round(ctxTime.now * audioContextStub.sampleRate)).toBe(21000);
            expect(audibleClicks.get(24000)).toEqual(preposted ? [true] : undefined);

            transportStoreState.value = { ...loop, isLooping: false, metronomeEnabled: true };
            await runTick(worker, 3000 / audioContextStub.sampleRate);

            expect(Math.round(ctxTime.now * audioContextStub.sampleRate)).toBe(24000);
            expect(stopAllScheduled).toHaveBeenCalledWith(24000 / audioContextStub.sampleRate);
            expect(audibleClicks.get(24000)).toEqual([true]);
        } finally {
            scheduleClickSpy.mockReset();
            vi.mocked(stopAllScheduled).mockReset();
        }
    });

    it('keeps the started click when enabling the loop causes a late wrap', async () => {
        const downbeatAt = 24000 / audioContextStub.sampleRate;
        let downbeatStopped = false;
        vi.mocked(stopAllScheduled).mockImplementation((cutoff) => {
            if (cutoff === undefined || cutoff < downbeatAt) {
                downbeatStopped = true;
            }
        });
        const straight = playingState({
            playheadPosition: 3,
            isLooping: false,
            loopStart: 1,
            loopEnd: 4,
            metronomeEnabled: true,
        });
        transportStoreState.value = straight;

        try {
            startPlayheadScheduler();
            const worker = schedulerWorker();
            for (let tick = 0; tick < 7; tick++) {
                await runTick(worker, 3000 / audioContextStub.sampleRate);
            }

            expect(ctxTime.now).toBe(21000 / audioContextStub.sampleRate);
            expect(scheduleClickSpy).toHaveBeenCalledWith(downbeatAt, true, 0.5);
            expect(downbeatStopped).toBe(false);

            transportStoreState.value = { ...straight, isLooping: true };
            await runTick(worker, 3750 / audioContextStub.sampleRate);

            expect(ctxTime.now).toBe(24750 / audioContextStub.sampleRate);
            expect(applyModulationSpy).toHaveBeenLastCalledWith(1.03125);
            expect(downbeatStopped).toBe(false);
        } finally {
            vi.mocked(stopAllScheduled).mockReset();
        }
    });

    it('forgets a held synth voice when an edit tears down the scheduled sources', async () => {
        midiStoreState.value = { notesByClipId: {}, probabilitySeed: 1 };
        transportStoreState.value = playingState();
        startPlayheadScheduler();
        const advance = holdSynthVoice();
        await runTick(schedulerWorker());
        expect(advance).toHaveBeenCalled();
        advance.mockClear();

        tempoMapStoreState.value = {
            changes: [{ id: 'tempo-edit', beat: 0, tempo: EDITED_BPM, curve: 'instant' }],
        };
        await runTick(schedulerWorker());
        await runTick(schedulerWorker());

        expect(advance).not.toHaveBeenCalled();
    });

    // A tempo edit landing between the seam tick and the stale seam instant used
    // to keep the pending seam alive: the published clock integrated the OLD
    // anchor under the NEW map until the stale instant, then fell into the
    // incoming pass's negative phase — published beats below loopStart — and the
    // rewound high-water mark re-opened the emission window at the incoming
    // phase, so the dying pass's remaining material never re-emitted after the
    // edit's teardown had cut it.
    it('re-anchors out of negative phase when an edit lands inside the pending window', async () => {
        trackStoreState.value = { tracks: [midiTrack([midiClip('clip-loop', 0, LOOP_BEATS)])] };
        midiStoreState.value = {
            notesByClipId: { 'clip-loop': [midiNote('note-dying', DYING_NOTE_BEAT, DYING_NOTE_PITCH)] },
            probabilitySeed: 1,
        };
        transportStoreState.value = playingState({
            playheadPosition: 0,
            isLooping: true,
            loopStart: 0,
            loopEnd: LOOP_BEATS,
        });

        startPlayheadScheduler();
        const worker = schedulerWorker();

        // Drive to the scheduled-seam tick — the first yeast panic marks it
        // (t≈1.96 s, playhead ≈3.92, seam instant ≈2.0 s on the old map).
        let ticks = 0;
        while (panicYeastRuntimeSpy.mock.calls.length === 0 && ticks < 200) {
            ticks++;
            await runTick(worker);
        }
        expect(panicYeastRuntimeSpy).toHaveBeenCalled();

        // One fine tick past the seam tick (t≈1.97 s, still short of the stale
        // seam instant), then the tempo map is replaced by a 60 BPM one.
        await runTick(worker, 0.01);
        tempoMapStoreState.value = {
            changes: [{ id: 'tempo-edit', beat: 0, tempo: EDITED_BPM, curve: 'instant' }],
        };

        // Run the pending window out under the new map and well past the stale
        // seam instant (t≈2.22 s).
        for (let index = 0; index < 25; index++) {
            await runTick(worker, 0.01);
        }

        // Every published beat across the whole run stays inside the region —
        // never the incoming pass's negative phase, never past loopEnd.
        const publishedBeats = applyModulationSpy.mock.calls.map(([beat]) => beat);
        expect(publishedBeats.length).toBeGreaterThan(0);
        for (const beat of publishedBeats) {
            expect(beat, `published beat ${beat}`).toBeGreaterThanOrEqual(-1e-9);
            expect(beat, `published beat ${beat}`).toBeLessThanOrEqual(LOOP_BEATS);
        }

        // The dying remainder's note — sitting inside the window the edit's
        // teardown cut — still fires after the edit: re-emitted once at its
        // original grid time and once by the re-anchored window, and nothing
        // more (no re-emission storm). The re-anchored window opens at the
        // PREVIOUS tick's dying position (t≈1.97 s), so the main integration
        // lands the re-emission on the note's exact grid time under the new
        // map: 3.95 beats at 60 BPM is t≈1.99 s. Anchoring at the tick's own
        // `now` instead double-counted the last grain and fired it at t≈1.98.
        const dying = scheduled.filter((note) => note.pitch === DYING_NOTE_PITCH);
        expect(dying.map((note) => note.time).sort((left, right) => left - right)).toEqual([
            expect.any(Number),
            expect.any(Number),
        ]);
        expect(dying[0]!.time).toBeCloseTo(1.975, 3);
        expect(dying[1]!.time).toBeCloseTo(1.99, 3);
        expect(scheduled).toHaveLength(2);
    });
});

/**
 * #4905 on the seam-edit re-anchor arm's wrap sub-case. The arm runs when a
 * transport edit lands while a seam is still pending; its wrap sub-case fires
 * when the dying pass had already carried the edited region's loop end at the
 * previous tick's instant. The re-anchored position is then the incoming
 * pass's, so — the exact situation the late-wrap arm was fixed for — no later
 * scan ever revisits the dying pass's tail, and on a region the edit shrank
 * below the look-ahead no seam will serve it either. A punch recording open
 * across that edit-induced wrap can therefore only see its punch-out at the
 * wrap itself. A continuing recording stages its pass after the punch checks;
 * a finalized punch has no recording refs left to stage.
 */
const arrangementEvents = vi.hoisted(
    () =>
        [] as Array<{
            kind: 'punch-in' | 'punch-out' | 'stage-take';
            at: number;
            beat?: number;
            take?: Parameters<typeof stageRecordingTake>[0];
        }>
);

describe('startPlayheadScheduler punch at the seam-edit wrap', () => {
    const SEAM_TICK_TIME = 1.96;
    const PUNCH_IN_BEAT = 3.85;
    const PUNCH_OUT_BEAT = 4;
    const EDITED_BPM = 210;
    const EDITED_LOOP_START = 3.9;
    const EDITED_LOOP_END = 4;

    function armedRecordingTrack(): Track {
        return {
            id: 'rec-1',
            name: 'Recording',
            kind: 'audio',
            muted: false,
            soloed: false,
            gain: 0.8,
            pan: 0,
            color: '#ff0000',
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
            activeAlternativeId: 'recording-alt',
            alternatives: [{ id: 'recording-alt', name: 'Recording', clips: [] }],
            vcaGroupId: null,
            midiOutputTrackId: null,
            followChordTrack: false,
            armed: true,
            inputId: 'dev-punch',
            clips: [
                {
                    id: 'rec-clip-1',
                    trackId: 'rec-1',
                    name: 'Recording',
                    type: 'audio',
                    startBeat: PUNCH_IN_BEAT,
                    endBeat: 8,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#ff0000',
                    locked: false,
                    muted: false,
                },
            ],
        };
    }

    function recordingPunchState(overrides: Partial<typeof defaultTransportState> = {}): typeof defaultTransportState {
        return playingState({
            playheadPosition: 0,
            isLooping: true,
            loopStart: 0,
            loopEnd: LOOP_BEATS,
            punchInEnabled: true,
            punchInBeat: PUNCH_IN_BEAT,
            punchOutBeat: PUNCH_OUT_BEAT,
            ...overrides,
        });
    }

    function punchOutsAtBeat(beat: number): Array<{ at: number; beat?: number }> {
        return arrangementEvents
            .filter((event) => event.kind === 'punch-out' && Math.abs((event.beat ?? -1) - beat) < 1e-6)
            .map((event) => ({ at: event.at, beat: event.beat }));
    }

    beforeEach(() => {
        vi.clearAllMocks();
        arrangementEvents.length = 0;
        evaluateFollowActionsMock.mockImplementation(() => ({ jumpToPosition: null, shouldStop: false }));
        tempoMapStoreState.value = { changes: [] };
        midiStoreState.value = null;
        // Module-global metronome dedup state; carried between tests otherwise.
        metronomeSchedulingState.lastBeat = -1;
        metronomeSchedulingState.firedClickTimes.clear();
        ctxTime.now = 0;
        schedulerTickSequence = 0;
        disposePlayheadScheduler();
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
        // Punch observation points, mirroring the sibling punch spec's harness:
        // every arrangement event lands here with the audio-clock instant of
        // its call, so the edit tick's finalize/stage ORDER is assertable.
        vi.mocked(startRecording).mockImplementation((atBeat) => {
            arrangementEvents.push({ kind: 'punch-in', at: ctxTime.now, beat: atBeat });
            return [];
        });
        vi.mocked(stopRecording).mockImplementation(async (atBeat) => {
            activeRecordingRef.current = [];
            arrangementEvents.push({ kind: 'punch-out', at: ctxTime.now, beat: atBeat });
            return 'closed';
        });
        vi.mocked(stageRecordingTake).mockImplementation((take) => {
            arrangementEvents.push({ kind: 'stage-take', at: ctxTime.now, take });
        });
    });

    afterEach(() => {
        activeRecordingRef.current = [];
        disposePlayheadScheduler();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('finalizes the punch recording at the edit-induced wrap without staging a full pass after closure', async () => {
        trackStoreState.value = { tracks: [armedRecordingTrack()] };
        transportStoreState.value = recordingPunchState();

        startPlayheadScheduler();
        const worker = schedulerWorker();

        // Drive to the scheduled-seam tick — the first yeast panic marks it
        // (t≈1.96 s, playhead ≈3.92, seam instant ≈2.0 s). The scan strides
        // 0.14 beats, so the scan first sits inside [3.85, 4.0) on that very
        // tick and the punch-in opens there, as in the sibling punch spec.
        let ticks = 0;
        while (panicYeastRuntimeSpy.mock.calls.length === 0 && ticks < 200) {
            ticks++;
            await runTick(worker);
        }
        expect(panicYeastRuntimeSpy).toHaveBeenCalled();
        const punchIns = arrangementEvents.filter(
            (event) => event.kind === 'punch-in' && Math.abs((event.beat ?? -1) - PUNCH_IN_BEAT) < 1e-6
        );
        expect(punchIns).toHaveLength(1);
        expect(punchIns[0]!.at).toBeCloseTo(SEAM_TICK_TIME, 3);

        // Fine ticks keep the pending seam alive (the stale instant is ≈2.0 s).
        // After the first one, mirror the state a real punch-in leaves behind —
        // the transport store's isRecording flag (the repository mock severs
        // that write) and the actively-recording clip ref the take staging
        // reads — so the edit tick runs against the production post-punch-in
        // state.
        await runTick(worker, 0.01);
        transportStoreState.value = recordingPunchState({ isRecording: true });
        activeRecordingRef.current = ['rec-clip-1'];
        await runTick(worker, 0.01);
        await runTick(worker, 0.01);
        // The recording is open and nothing has closed it.
        expect(arrangementEvents.some((event) => event.kind === 'punch-out')).toBe(false);

        // The edit: the tempo map is replaced by a 210 BPM one and the loop
        // region shrinks to [3.9, 4.0] — 0.1 beats against a 0.35 beat
        // look-ahead, so no seam will ever serve it again. The dying pass
        // integrates the still-pending seam's anchor to ≈4.025 at the PREVIOUS
        // tick's instant — past the new loop end — so the re-anchor arm takes
        // its wrap sub-case this tick: the position becomes the incoming
        // pass's ≈3.925, and the punch checks scan from ≈3.96 on — below the
        // punch-out beat — for the rest of the run.
        tempoMapStoreState.value = {
            changes: [{ id: 'tempo-edit', beat: 0, tempo: EDITED_BPM, curve: 'instant' }],
        };
        transportStoreState.value = recordingPunchState({
            loopStart: EDITED_LOOP_START,
            loopEnd: EDITED_LOOP_END,
            isRecording: true,
        });
        await runTick(worker, 0.01);
        const editTickTime = ctxTime.now;

        // The punch-out is due at the edit-induced wrap itself. Unfixed, this
        // tick stages the pass-span take inside the arm and fires no punch-out
        // at all — the punch-out only lands at a later ordinary wrap, with the
        // take staged before its recording ever finalized.
        const editTickEvents = arrangementEvents.filter((event) => event.at === editTickTime);
        const editTickPunchOuts = editTickEvents.filter(
            (event) => event.kind === 'punch-out' && Math.abs((event.beat ?? -1) - PUNCH_OUT_BEAT) < 1e-6
        );
        expect(editTickPunchOuts).toHaveLength(1);
        expect(schedulerSession.punchRecordingActive).toBe(false);
        // Finalization clears the recording refs synchronously. A full pass
        // staged afterwards would claim material the punched clip never captured.
        const editTickStages = editTickEvents.filter((event) => event.kind === 'stage-take');
        expect(editTickStages).toEqual([]);
        expect(activeRecordingRef.current).toEqual([]);

        // Settle the following passes: the recording must not finalize twice —
        // the ordinary wrap ticks after the edit see it already closed.
        for (let index = 0; index < 5; index++) {
            await runTick(worker, 0.01);
        }
        expect(punchOutsAtBeat(PUNCH_OUT_BEAT)).toHaveLength(1);
    });

    it('stages the continuing recording at the edit-induced wrap after checking the punch boundary', async () => {
        trackStoreState.value = { tracks: [armedRecordingTrack()] };
        transportStoreState.value = recordingPunchState({ punchOutBeat: 8 });
        startPlayheadScheduler();
        const worker = schedulerWorker();
        let ticks = 0;
        while (panicYeastRuntimeSpy.mock.calls.length === 0 && ticks < 200) {
            ticks++;
            await runTick(worker);
        }
        expect(panicYeastRuntimeSpy).toHaveBeenCalled();
        expect(arrangementEvents.filter((event) => event.kind === 'punch-in')).toEqual([
            { kind: 'punch-in', at: expect.closeTo(SEAM_TICK_TIME, 3), beat: PUNCH_IN_BEAT },
        ]);
        await runTick(worker, 0.01);
        transportStoreState.value = recordingPunchState({ isRecording: true, punchOutBeat: 8 });
        activeRecordingRef.current = ['rec-clip-1'];
        await runTick(worker, 0.01);
        await runTick(worker, 0.01);
        const punch = schedulerSession.automaticPunch;
        if (!punch) {
            throw new Error('The continuing recording must retain its automatic punch.');
        }
        const checkEnding = vi.spyOn(punch, 'ready');
        tempoMapStoreState.value = {
            changes: [{ id: 'tempo-edit', beat: 0, tempo: EDITED_BPM, curve: 'instant' }],
        };
        transportStoreState.value = recordingPunchState({
            loopStart: EDITED_LOOP_START,
            loopEnd: EDITED_LOOP_END,
            isRecording: true,
            punchOutBeat: 8,
        });
        await runTick(worker, 0.01);
        const editStages = arrangementEvents.filter((event) => event.kind === 'stage-take' && event.at === ctxTime.now);
        expect(editStages).toHaveLength(1);
        expect(editStages[0]!.take).toMatchObject({
            trackId: 'rec-1',
            clipId: 'rec-clip-1',
            name: 'Take 1',
            startBeat: EDITED_LOOP_START,
            sourceOffsetBeats: expect.closeTo(EDITED_LOOP_START - PUNCH_IN_BEAT, 10),
            passEndContextSeconds: expect.closeTo(2, 10),
        });
        expect(Math.abs(editStages[0]!.take!.endBeat - EDITED_LOOP_END)).toBeLessThanOrEqual(BEAT_EPSILON);
        expect(arrangementEvents.filter((event) => event.kind === 'punch-out')).toEqual([]);
        expect(schedulerSession.punchRecordingActive).toBe(true);
        expect(activeRecordingRef.current).toEqual(['rec-clip-1']);
        expect(arrangementEvents.indexOf(editStages[0]!)).toBeGreaterThan(
            arrangementEvents.findIndex((event) => event.kind === 'punch-in')
        );
        expect(checkEnding).toHaveBeenCalledOnce();
        expect(checkEnding).toHaveReturnedWith(false);
        expect(vi.mocked(stageRecordingTake).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
            checkEnding.mock.invocationCallOrder[0]!
        );
    });
});

/**
 * The seam-edit wrap sub-case relocates playback to the edited loop start, so it
 * must lift what stored playback left engaged and drop the stored moves still
 * queued for the old timeline, exactly as the late wrap and a jump do, before the
 * window opening there restores the value in force.
 */
describe('startPlayheadScheduler stored controllers at the seam-edit wrap', () => {
    const EDITED_BPM = 210;
    const EDITED_LOOP_START = 3.9;
    const EDITED_LOOP_END = 4;
    const stored: string[] = [];

    const grandBouleControls = {
        ready: true,
        noteOn: vi.fn(),
        noteOff: vi.fn(),
        noteExpression: vi.fn(),
        setSustain: (position: number, frame?: number, isStored?: boolean) => {
            stored.push(`sustain ${position} ${frame === undefined ? 'now' : 'framed'}${isStored ? ' stored' : ''}`);
        },
        setSostenuto: vi.fn(),
        setUnaCorda: vi.fn(),
        discardStoredPedals: () => {
            stored.push('discard');
        },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        stored.length = 0;
        forgetStoredControllerEngagements();
        evaluateFollowActionsMock.mockImplementation(() => ({ jumpToPosition: null, shouldStop: false }));
        tempoMapStoreState.value = { changes: [] };
        metronomeSchedulingState.lastBeat = -1;
        metronomeSchedulingState.firedClickTimes.clear();
        ctxTime.now = 0;
        schedulerTickSequence = 0;
        disposePlayheadScheduler();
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
        trackStripStub.deviceNodes = [{ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls }];
        trackStoreState.value = {
            tracks: [
                {
                    ...(midiTrack([midiClip('clip-pedal', 0, 8)]) as object),
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                    sends: [],
                },
            ],
        };
        // Pedal down at 3.5, up at 3.7 and down again at 3.8: the dying pass leaves it down, and the
        // value in force at the edited loop start 3.9 is down.
        midiStoreState.value = {
            notesByClipId: { 'clip-pedal': [] },
            ccByClipId: {
                'clip-pedal': [
                    { id: 'down', controller: 64, value: 127, beat: 3.5, channel: 0 },
                    { id: 'up', controller: 64, value: 0, beat: 3.7, channel: 0 },
                    { id: 'down-again', controller: 64, value: 127, beat: 3.8, channel: 0 },
                ],
            },
            probabilitySeed: 1,
        };
    });

    afterEach(() => {
        trackStripStub.deviceNodes = [];
        disposePlayheadScheduler();
        vi.unstubAllGlobals();
    });

    it('drops the stored moves queued for the old timeline and restores the loop start without lifting the pedal', async () => {
        transportStoreState.value = playingState({
            playheadPosition: 0,
            isLooping: true,
            loopStart: 0,
            loopEnd: LOOP_BEATS,
        });
        startPlayheadScheduler();
        const worker = schedulerWorker();

        // To the scheduled-seam tick, as the sibling cases do; the dying pass has by
        // now posted the whole lane and left the pedal down.
        let ticks = 0;
        while (panicYeastRuntimeSpy.mock.calls.length === 0 && ticks < 200) {
            ticks++;
            await runTick(worker);
        }
        expect(panicYeastRuntimeSpy).toHaveBeenCalled();
        await runTick(worker, 0.01);
        await runTick(worker, 0.01);
        await runTick(worker, 0.01);
        expect(stored.filter((entry) => entry.startsWith('sustain 1'))).not.toEqual([]);
        stored.length = 0;

        // The edit: a 210 BPM map and a loop of 0.1 beats the dying pass had already carried
        // the end of, so the seam-edit arm takes its wrap sub-case this tick.
        tempoMapStoreState.value = {
            changes: [{ id: 'tempo-edit', beat: 0, tempo: EDITED_BPM, curve: 'instant' }],
        };
        transportStoreState.value = playingState({
            playheadPosition: 0,
            isLooping: true,
            loopStart: EDITED_LOOP_START,
            loopEnd: EDITED_LOOP_END,
        });
        await runTick(worker, 0.01);

        // Dropped first, then the value in force at 3.9 (down) restored at its frame, with no lift between.
        expect(stored.slice(0, 2)).toEqual(['discard', 'sustain 1 framed stored']);
    });
});
