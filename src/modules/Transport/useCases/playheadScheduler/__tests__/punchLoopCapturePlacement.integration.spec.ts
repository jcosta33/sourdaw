import {
    getHeads,
    clone as cloneAutomergeDoc,
    load as loadAutomergeDoc,
    save as saveAutomergeDoc,
} from '@automerge/automerge';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    discardRecording,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getRecordingMidiAdmission,
    getArrangementHandlers,
    recordingMidiSourceBeatAt,
    isRecordingMidiInputExcluded,
    resolveClipsWithComping,
    retireRecordingMidiAdmission,
    setArrangementEventBus,
    stageRecordingTake,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { registeredParameterChase } from '#/modules/AudioEngine/ports';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    builtinSynthVoice,
    configureOfflineMidiEventProjection,
    configureOfflinePpqEndpointProjection,
    readAudioEngine,
    renderTrackSubgraphOffline,
    type startAudioRecording,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    captureEventPositionAt,
    projectMidiClipPlayback,
    isValidMidiNoteSnapshot,
    setMidiInputTrack,
    setMonitoredSynthVoicePort,
    setRecordingMidiAdmissionPort,
    triggerLiveNoteOff,
    triggerLiveNoteOn,
} from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { secondsBetweenBeats } from '../../../models/TempoMap';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { getTransportHandlers } from '../../getTransportHandlers';
import { projectPpqEndpoints } from '../../projectPpqEndpoints';
import { prepareMonitoredSynthVoice } from '../../scheduling/startMonitoredSynthVoice';
import { resolveTempoAtBeat } from '../../tempoMap/resolveTempoAtBeat';
import { captureNativeRecordingContext } from '../../transportControls/captureNativeRecordingContext';
import { executePlayheadSeek } from '../../transportControls/executePlayheadSeek';
import { finalizeAutomaticRecording } from '../../transportControls/finalizeAutomaticRecording';
import { pausePlayback } from '../../transportControls/pausePlayback';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

type RecordingResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];
type InputCapture = {
    inputId: string;
    admissionGate: Promise<void> | null;
    zeroFrame: number;
    readerPublished: boolean;
    readerCalls: number;
    terminal: ((result: RecordingResult) => void) | null;
    buffer: AudioBuffer | null;
    pcmOffset: number;
};

const hardware = vi.hoisted(() => ({
    now: 50,
    sampleRate: 48000,
    latencySeconds: 0.1,
    drainSeconds: 0,
    captureEndSeconds: null as number | null,
    terminal: null as ((result: RecordingResult) => void) | null,
    inputs: new Map<string, InputCapture>(),
    zeroFrame: 0,
    deferFirstFrame: false,
    tornFirstFrame: false,
    hideFirstFrame: false,
    starts: 0,
    refuseCapture: false,
    buffer: null as AudioBuffer | null,
    correlation: null as { beat: number; contextSeconds: number } | null,
    flushGate: null as Promise<void> | null,
    flushes: 0,
    admissionGate: null as Promise<void> | null,
    midiPreparationGate: null as Promise<void> | null,
    midiPreparationCalls: 0,
    rollGate: null as Promise<void> | null,
    nativeHold: false,
    nativeCursorBeat: null as ((now: number) => number) | null,
    captureLag: 0,
    nativePresentationLead: 0,
    nativeAudibleNow: null as number | null,
    nativeSampleOffset: 0,
    nativeTimingUnavailable: false,
    forwardAuthorized: true,
    nativeStampUnavailable: false,
    outputContextOffset: 0,
    outputTimestampUnavailable: false,
    outputLatency: 0,
    trackLatency: 0,
    nativeWraps: 0,
    previousNativeBeat: null as number | null,
    previousNativeSampleSeconds: -Infinity,
    nativeAdmissionSerial: 0,
    nativeGeometrySignature: '',
    followJump: null as number | null,
    rollStarts: 0,
    rollContinuationAdvance: 0,
    sourceStarts: [] as { contextSeconds: number; sourceSeconds: number; durationSeconds: number }[],
    finalizedAtFlush: null as { active: string[]; endBeat: number | undefined } | null,
}));

vi.mock('#/modules/AudioEngine/useCases', async (original) => {
    const real = await original<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...real,
        getAudioContext: () => ({
            sampleRate: hardware.sampleRate,
            baseLatency: hardware.latencySeconds,
            outputLatency: hardware.outputLatency,
            state: 'running',
            getOutputTimestamp: () => {
                if (hardware.outputTimestampUnavailable) {
                    return {};
                }
                return {
                    contextTime: hardware.now + hardware.outputContextOffset,
                    performanceTime: hardware.now * 1000,
                };
            },
            get currentTime() {
                return hardware.now;
            },
            createGain: () => ({
                connect: () => {},
                disconnect: () => {},
                gain: {
                    cancelScheduledValues: () => {},
                    setValueAtTime: () => {},
                    linearRampToValueAtTime: () => {},
                },
            }),
        }),
        getCurrentTime: () => hardware.now,
        ensureTrackStrip: () => ({ gainNode: {} }),
        createBufferSource: () => ({
            connect: () => {},
            disconnect: () => {},
            playbackRate: { value: 1 },
            start: (contextSeconds: number, sourceSeconds: number, durationSeconds: number) => {
                hardware.sourceStarts.push({ contextSeconds, sourceSeconds, durationSeconds });
            },
        }),
        resumeEngine: () => Promise.resolve(),
        nativeLiveGraphSessionOffered: () => hardware.nativeHold,
        getCompensationDelay: () => hardware.trackLatency,
        createNativeRecordingCaptureClock: () => {
            type Snapshot = NonNullable<ReturnType<typeof real.createNativeRecordingCaptureClock>['last']>;
            let last: Snapshot | null = null;
            const rawEpochs = new Map<number, { first: Snapshot; latest: Snapshot }>();
            const calibrationAnchor = hardware.now;
            return {
                get admission() {
                    if (!hardware.nativeCursorBeat || hardware.nativeStampUnavailable) {
                        return null;
                    }
                    return {
                        serial: hardware.nativeAdmissionSerial,
                        clockIdentity: 'fixture-native-stream',
                        loopWraps: hardware.nativeWraps,
                    };
                },
                get last() {
                    return last;
                },
                read: () => {
                    if (!hardware.nativeCursorBeat) {
                        return { carrier: 'browser' as const };
                    }
                    const geometry = captureNativeRecordingContext().recordingGeometry;
                    const signature = JSON.stringify([
                        geometry.loopStart,
                        geometry.loopEnd,
                        geometry.isLooping,
                        tempoMapStore.value,
                        transportStore.value?.tempo,
                        hardware.followJump,
                    ]);
                    if (signature !== hardware.nativeGeometrySignature) {
                        hardware.nativeAdmissionSerial++;
                        hardware.nativeGeometrySignature = signature;
                    }
                    const age = hardware.now < 51.5 ? 0 : hardware.captureLag;
                    const sampleSeconds = Math.max(
                        hardware.previousNativeSampleSeconds,
                        hardware.now - age + hardware.nativePresentationLead
                    );
                    const beat =
                        hardware.followJump ??
                        hardware.nativeCursorBeat(hardware.now + hardware.nativePresentationLead);
                    if (sampleSeconds >= hardware.previousNativeSampleSeconds) {
                        if (
                            hardware.previousNativeBeat !== null &&
                            beat < hardware.previousNativeBeat &&
                            hardware.followJump === null
                        ) {
                            hardware.nativeWraps++;
                        }
                        hardware.previousNativeBeat = beat;
                        hardware.previousNativeSampleSeconds = sampleSeconds;
                    }
                    // The public capture port supplies an already calibrated dated
                    // observation. Its parser/feed/correlation are independently
                    // exercised in AudioEngine's owning real-feed spec.
                    const raw: Snapshot = {
                        songSeconds: geometry.secondsAtBeat(beat),
                        contextSeconds:
                            hardware.now +
                            hardware.outputContextOffset +
                            (sampleSeconds +
                                hardware.nativeSampleOffset -
                                calibrationAnchor +
                                (calibrationAnchor - hardware.now)),
                        audibleContextSeconds: hardware.nativeAudibleNow ?? hardware.now + hardware.outputContextOffset,
                        loopWraps: hardware.nativeWraps,
                        admission: {
                            geometry,
                            admittedBatch: 1,
                            serial: hardware.nativeAdmissionSerial,
                            located: hardware.followJump !== null,
                        },
                        geometry,
                        clockIdentity: 'fixture-native-stream',
                        uncertaintySeconds: 0,
                        calibrationAgeSeconds: 0,
                        localUncertaintySeconds: null,
                        quality: 'estimated',
                        forwardAuthorized: hardware.forwardAuthorized,
                    };
                    if (!hardware.nativeStampUnavailable) {
                        const epoch = rawEpochs.get(raw.admission.serial);
                        if (epoch) {
                            epoch.latest = raw;
                        } else {
                            rawEpochs.set(raw.admission.serial, { first: raw, latest: raw });
                        }
                    }
                    if (hardware.nativeTimingUnavailable || hardware.nativeStampUnavailable) {
                        return { carrier: 'native' as const, status: 'unavailable' as const };
                    }
                    const observations = [...rawEpochs.values()].flatMap(({ first, latest }) => [first, latest]);
                    last = { ...raw, observations };
                    return { carrier: 'native' as const, status: 'available' as const, snapshot: last };
                },
            };
        },
        readAudioEngine: () => {
            const engine = real.readAudioEngine();
            return {
                ...engine,
                ensureTrackStrip: engine.ensureTrackStrip.bind(engine),
                getTrackStrip: engine.getTrackStrip.bind(engine),
                beginAudioPreviewIntent: () => ({
                    signal: new AbortController().signal,
                    isCurrent: () => true,
                    release: vi.fn(),
                }),
                setTransportInfo: vi.fn(),
            };
        },
        stopAllScheduled: vi.fn(),
        refreshSidechainAlignment: vi.fn(),
        scheduleAdjustmentLayers: vi.fn(),
        cancelTrackAutomationRamps: vi.fn(),
        stopNativeLiveGraphSession: () => Promise.resolve(),
        startAudioRecording: async (
            id: string,
            terminal: (result: RecordingResult) => void,
            inputId: string | null | undefined,
            onCaptureClock?: Parameters<typeof real.startAudioRecording>[3]
        ) => {
            hardware.starts++;
            if (hardware.refuseCapture) {
                return false;
            }
            if (hardware.inputs.size > 0) {
                const input = hardware.inputs.get(id);
                if (!input || input.inputId !== inputId) {
                    throw new Error('Recording did not request its track-owned input');
                }
                input.terminal = terminal;
                await input.admissionGate;
                onCaptureClock?.(() => {
                    input.readerCalls++;
                    if (input.zeroFrame === 0) {
                        return { status: 'pending' };
                    }
                    return {
                        status: 'captured',
                        contextSeconds: input.zeroFrame / hardware.sampleRate,
                        capturedThroughContextSeconds: hardware.captureEndSeconds ?? hardware.now,
                    };
                });
                input.readerPublished = true;
                return true;
            }
            hardware.terminal = terminal;
            await hardware.admissionGate;
            // Hardware seam: first nonempty sample is measured here on the capture clock.
            if (!hardware.deferFirstFrame) {
                hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
            }
            onCaptureClock?.(() => {
                if (hardware.hideFirstFrame) {
                    return { status: 'retry' };
                }
                if (hardware.zeroFrame === 0) {
                    return { status: hardware.tornFirstFrame ? 'retry' : 'pending' };
                }
                return {
                    status: 'captured',
                    contextSeconds: hardware.zeroFrame / hardware.sampleRate,
                    capturedThroughContextSeconds: hardware.captureEndSeconds ?? hardware.now,
                };
            });
            hardware.correlation = { beat: playheadClockRef.beat, contextSeconds: playheadClockRef.audioTimeSeconds };
            return true;
        },
        stopAudioRecording: () => {
            if (hardware.inputs.size > 0) {
                const captures = Array.from(hardware.inputs.values())
                    .filter((input) => input.terminal !== null)
                    .map((input) => ({
                        input,
                        length:
                            Math.round(
                                (hardware.captureEndSeconds ?? hardware.now + hardware.drainSeconds) *
                                    hardware.sampleRate
                            ) - input.zeroFrame,
                    }));
                hardware.flushes++;
                return Promise.resolve(hardware.flushGate).then(() => {
                    for (const { input, length } of captures) {
                        const terminal = input.terminal;
                        input.terminal = null;
                        input.buffer = createCapturedBuffer(length, input.pcmOffset);
                        terminal?.({
                            kind: 'completed',
                            buffer: input.buffer,
                            sampleZeroContextFrame: input.zeroFrame,
                            sampleRate: hardware.sampleRate,
                        });
                    }
                });
            }
            const terminal = hardware.terminal;
            hardware.terminal = null;
            if (!terminal) {
                return Promise.resolve();
            }
            hardware.flushes++;
            hardware.finalizedAtFlush = {
                active: [...activeRecordingRef.current],
                endBeat: trackStore.value?.tracks[0]?.clips[0]?.endBeat,
            };
            const length =
                Math.round((hardware.captureEndSeconds ?? hardware.now + hardware.drainSeconds) * hardware.sampleRate) -
                hardware.zeroFrame;
            return Promise.resolve(hardware.flushGate).then(() => {
                const buffer = createCapturedBuffer(length);
                hardware.buffer = buffer;
                terminal({
                    kind: 'completed',
                    buffer,
                    sampleZeroContextFrame: hardware.zeroFrame,
                    sampleRate: hardware.sampleRate,
                });
            });
        },
        readNativeEnginePlayheadSeconds: () => {
            const beat = hardware.nativeCursorBeat?.(hardware.now);
            if (beat === undefined || !Number.isFinite(beat)) {
                return null;
            }
            return captureNativeRecordingContext().recordingGeometry.secondsAtBeat(beat);
        },
    };
});
vi.mock('../../transportControls/startNativeSessionAtBeat', () => ({
    startNativeSessionAtBeat: () => {
        hardware.rollStarts++;
        return hardware.rollGate ?? Promise.resolve();
    },
}));
vi.mock('../../transportControls/startPlayback', async (original) => {
    const real = await original<typeof import('../../transportControls/startPlayback')>();
    return {
        startPlayback: async (...args: Parameters<typeof real.startPlayback>) => {
            await real.startPlayback(...args);
            hardware.now += hardware.rollContinuationAdvance;
        },
    };
});
vi.mock('../../scheduling/prepareInitialMidiWindow', async (original) => {
    const real = await original<typeof import('../../scheduling/prepareInitialMidiWindow')>();
    return {
        ...real,
        prepareInitialMidiWindow: async (...args: Parameters<typeof real.prepareInitialMidiWindow>) => {
            hardware.midiPreparationCalls++;
            if (hardware.midiPreparationGate) {
                await hardware.midiPreparationGate;
            }
            return real.prepareInitialMidiWindow(...args);
        },
    };
});
vi.mock('../../scheduling/scheduleMidiNotes', async (original) => ({
    ...(await original<typeof import('../../scheduling/scheduleMidiNotes')>()),
    scheduleMidiNotes: () => Promise.resolve(),
}));
vi.mock('../../scheduling/scheduleAudioClips', () => ({ scheduleAudioClips: vi.fn() }));
vi.mock('../../scheduling/scheduleMetronome', () => ({ scheduleMetronome: vi.fn() }));
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({ applyAutomation: () => new Set() }));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
vi.mock('../../transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: () => Promise.resolve() }));
vi.mock('../../ensureTrackStrips', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [], hostedEffectActivations: [] })),
}));
vi.mock('../../evaluateFollowActions', () => ({
    evaluateFollowActions: () => ({ jumpToPosition: hardware.followJump, shouldStop: false }),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/Automation/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Automation/useCases')>()),
    startAutomationRecording: vi.fn(),
    stopAutomationRecording: vi.fn(),
    applyModulation: vi.fn(),
    applyModulationToEngine: vi.fn(),
}));

function createCapturedBuffer(length: number, pcmOffset = 0): AudioBuffer {
    const pcm = Float32Array.from({ length }, (_value, index) => pcmOffset + index);
    return {
        duration: length / hardware.sampleRate,
        length,
        sampleRate: hardware.sampleRate,
        numberOfChannels: 1,
        getChannelData: () => pcm,
        copyFromChannel: (target, _channel, offset = 0) => target.set(pcm.subarray(offset, offset + target.length)),
        copyToChannel: (source, _channel, offset = 0) => pcm.set(source, offset),
    };
}

const TRACK_ID = 'punch-audio';
const TICK_SECONDS = 0.0625;
let sequence = 0;
type Project = { tracks: NonNullable<typeof trackStore.value>; takeLanes: NonNullable<typeof takeLaneStore.value> };

async function tick(seconds = TICK_SECONDS): Promise<void> {
    hardware.now += seconds;
    const received = performance.timeOrigin + performance.now();
    const worker = schedulerSession.worker;
    if (!worker?.onmessage) {
        throw new Error('Scheduler worker did not open');
    }
    worker.onmessage(
        new MessageEvent('message', {
            data: {
                type: 'tick',
                generation: schedulerSession.generation,
                sequence: ++sequence,
                scheduledAtMs: received - 2,
                sentAtMs: received,
            },
        })
    );
    await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false), { interval: 1 });
}

async function advanceUntil(predicate: () => boolean): Promise<void> {
    for (let count = 0; count < 128 && !predicate(); count++) {
        await tick();
    }
    expect(predicate()).toBe(true);
}

function lane() {
    const result = takeLaneStore.value?.lanes.find((row) => row.trackId === TRACK_ID);
    if (!result) {
        throw new Error('Real recorder did not stage a take lane');
    }
    return result;
}

function recordedClips() {
    return trackStore.value!.tracks.find((track) => track.id === TRACK_ID)!.clips;
}

function expectFlatTakesOnClip(clip: { id: string; startBeat: number; endBeat: number }): void {
    const flat = lane().takes.filter((take) => take.clipId === clip.id && take.sourceOffsetBeats === undefined);
    expect(flat).toHaveLength(1);
    expect(flat[0]!.startBeat).toBe(clip.startBeat);
    expect(flat[0]!.endBeat).toBe(clip.endBeat);
}

async function expectUncompedSourceEnding(endBeat: number): Promise<void> {
    const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
        '../../scheduling/scheduleAudioClips'
    );
    const clip = recordedClips()[0]!;
    hardware.sourceStarts = [];
    scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
        ...transportStore.value!,
        isLooping: false,
    });
    expect(hardware.sourceStarts).toHaveLength(1);
    const source = hardware.sourceStarts[0]!;
    expect(source.contextSeconds + source.durationSeconds - hardware.now).toBeCloseTo(
        (endBeat - clip.startBeat) / 2,
        10
    );
    const firstFrame = Math.round(source.sourceSeconds * hardware.sampleRate);
    const lastFrame = Math.round((source.sourceSeconds + source.durationSeconds) * hardware.sampleRate) - 1;
    expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(firstFrame);
    expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
    expect(lastFrame).toBeLessThan(hardware.buffer!.length - 1);
}

function expectProjectProjection(): void {
    flushAutomergeStorageWrites();
    const raw = getCrdtDoc<Project>('root')!;
    expect(raw.tracks.tracks).toEqual(trackStore.value!.tracks);
    expect(raw.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
}

/** Reloads Automerge geometry while retaining live Undo objects; this is not a session-mirror hydration oracle. */
function reloadSavedRecordingGeometryWithLiveHistory(): void {
    flushAutomergeStorageWrites();
    const current = getCrdtDoc<Project>('root');
    if (!current) {
        throw new Error('Expected a recorded project to save');
    }
    const saved = saveAutomergeDoc(current);
    const loaded = loadAutomergeDoc<Project>(saved);
    expect(loaded).toEqual(current);
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    expectProjectProjection();
}

describe('punch audio capture loop placement', () => {
    beforeEach(async () => {
        fillAudioEngineToken();
        fillAudioEngineToken(readAudioEngine());
        vi.mocked(notifyUser).mockClear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('punch audio capture loop placement');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        initAudioBufferCacheAccess();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus(createEventBus());
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        transportStore.set({
            ...defaultTransportState,
            isPlaying: false,
            tempo: 120,
            playheadPosition: 8,
            isLooping: true,
            loopStart: 8,
            loopEnd: 12,
        });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        await executeAppAction(
            { type: 'addTrack', payload: { id: TRACK_ID, kind: 'audio', name: 'Punch audio' } },
            { skipUndo: true }
        );
        await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: true } }, { skipUndo: true });
        flushAutomergeStorageWrites();
        hardware.latencySeconds = 0.1;
        hardware.now = 50;
        setGestureClockSource({ getAudioTimeSeconds: () => hardware.now, readNativeCursorBeats: () => null });
        hardware.terminal = null;
        hardware.inputs.clear();
        hardware.buffer = null;
        hardware.drainSeconds = 0;
        hardware.captureEndSeconds = null;
        hardware.starts = 0;
        hardware.refuseCapture = false;
        hardware.deferFirstFrame = false;
        hardware.tornFirstFrame = false;
        hardware.hideFirstFrame = false;
        hardware.zeroFrame = 0;
        hardware.correlation = null;
        hardware.flushGate = null;
        hardware.flushes = 0;
        hardware.finalizedAtFlush = null;
        hardware.sourceStarts = [];
        hardware.admissionGate = null;
        hardware.midiPreparationGate = null;
        hardware.midiPreparationCalls = 0;
        hardware.rollGate = null;
        hardware.nativeHold = false;
        hardware.nativeCursorBeat = null;
        hardware.captureLag = 0;
        hardware.nativePresentationLead = 0;
        hardware.nativeAudibleNow = null;
        hardware.nativeSampleOffset = 0;
        hardware.nativeTimingUnavailable = false;
        hardware.forwardAuthorized = true;
        hardware.nativeStampUnavailable = false;
        hardware.outputContextOffset = 0;
        hardware.outputTimestampUnavailable = false;
        hardware.outputLatency = 0;
        hardware.trackLatency = 0;
        hardware.nativeWraps = 0;
        hardware.previousNativeBeat = null;
        hardware.previousNativeSampleSeconds = -Infinity;
        hardware.nativeAdmissionSerial = 0;
        hardware.nativeGeometrySignature = '';
        vi.spyOn(performance, 'now').mockImplementation(() => hardware.now * 1000);
        hardware.followJump = null;
        hardware.rollStarts = 0;
        hardware.rollContinuationAdvance = 0;
        sequence = 0;
        playheadWrapCountRef.current = 0;
        disposePlayheadScheduler();
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: MessageEvent) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
    });

    afterEach(async () => {
        disposePlayheadScheduler();
        hardware.terminal = null;
        hardware.inputs.clear();
        await recordingLifecycle.waitForCommits();
        activeRecordingRef.current = [];
        clearUndoHistory();
        clearHandlerRegistry();
        resetActionReplayAuthority();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('keeps initial seam staging stable while delayed admission chooses the captured pass clock', async () => {
        const ready = Promise.withResolvers<void>();
        hardware.admissionGate = ready.promise;
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 11.9,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 13,
        });
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
        const playback = startPlayback(onRoll);
        try {
            await vi.waitFor(() => expect(lane().takes).toHaveLength(2), { interval: 1 });
            const staged = takeLaneStore.value;
            const stagedIds = lane().takes.map((take) => take.id);
            expect(onRoll).not.toHaveBeenCalled();
            hardware.now = 52;
            ready.resolve();
            await playback;

            expect(onRoll).toHaveBeenCalledExactlyOnceWith(52.1, 11.9);
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(52.15, 12);
            expect(takeLaneStore.value).toBe(staged);
            expect(lane().takes.map((take) => take.id)).toEqual(stagedIds);

            hardware.now = 52.3;
            await stopPlayback();
            const completed = lane().takes.find((take) => take.id === stagedIds[1]);
            expect(completed).toBeDefined();
            expect(Math.round(completed!.passDepthSeconds! * 48000)).toBe(9600);
            expect(Math.round(completed!.passSourceEndSeconds! * 48000)).toBe(12000);
        } finally {
            ready.resolve();
            await playback;
        }
    });

    it('places delayed first PCM when Record joins playback and replays its saved geometry', async () => {
        hardware.now = 50.2;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        startPlayheadScheduler();
        expect(playheadClockRef).toMatchObject({ beat: 10, audioTimeSeconds: 50.2 });
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        expect(hardware.zeroFrame).toBe(0);
        expect(hardware.rollStarts).toBe(0);
        expect(hardware.latencySeconds).toBe(0.1);

        hardware.now = 50.4;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await tick(0);
        hardware.now = 50.6;
        await stopPlayback();
        const clips = structuredClone(recordedClips());
        const takes = structuredClone(lane().takes);
        const clip = clips[0]!;
        expect(clip.startBeat).toBeCloseTo(10.2, 10);
        expect(clip.audioOffsetBeats ?? 0).toBe(0);
        // The short-clip carrier remains one beat; its source still ends at 10.6.
        expect(clip.endBeat).toBeCloseTo(11.2, 10);
        expect(clip.startBeat + hardware.buffer!.duration * 2).toBeCloseTo(10.6, 10);
        expect(hardware.zeroFrame).toBe(2419200);
        expect(hardware.buffer!.length).toBe(9600);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
        expect(hardware.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBe(0);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.2, 10);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
        expectProjectProjection();
    });

    it('retains the first input across a sounded seam while another armed input awaits admission', async () => {
        const secondTrackId = 'second-punch-audio';
        await executeAppAction(
            { type: 'addTrack', payload: { id: secondTrackId, kind: 'audio', name: 'Second input' } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'armTrack', payload: { trackId: secondTrackId, armed: true } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'setTrackInput', payload: { trackId: TRACK_ID, inputId: 'mic-first' } },
            { skipUndo: true }
        );
        await executeAppAction(
            { type: 'setTrackInput', payload: { trackId: secondTrackId, inputId: 'mic-second' } },
            { skipUndo: true }
        );
        let admitSecond!: () => void;
        const first: InputCapture = {
            inputId: 'mic-first',
            admissionGate: null,
            zeroFrame: 0,
            readerPublished: false,
            readerCalls: 0,
            terminal: null,
            buffer: null,
            pcmOffset: 0,
        };
        const second: InputCapture = {
            ...first,
            inputId: 'mic-second',
            admissionGate: new Promise<void>((resolve) => {
                admitSecond = resolve;
            }),
            pcmOffset: 100000,
        };
        hardware.inputs.set(TRACK_ID, first);
        hardware.inputs.set(secondTrackId, second);
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(first.readerPublished).toBe(true), { interval: 1 });
        expect(hardware.starts).toBe(2);
        expect(second.readerPublished).toBe(false);
        expect(recordingLifecycle.hasPendingRecordingStart()).toBe(true);
        expect(activeRecordingRef.current).toEqual([]);
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        hardware.now = 51.05;
        first.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await tick(0);
        await tick(0.075);
        expect(playheadWrapCountRef.current).toBe(1);
        expect(playheadClockRef.beat).toBeCloseTo(8.05, 10);
        expect(first.readerCalls).toBeGreaterThan(0);
        expect(second.readerPublished).toBe(false);
        expect(activeRecordingRef.current).toEqual([]);

        hardware.now = 51.2;
        second.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        admitSecond();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(2), { interval: 1 });
        expect(second.readerPublished).toBe(true);
        expect(first.zeroFrame).toBe(2450400);
        expect(second.zeroFrame).toBe(2457600);
        hardware.now = 51.4;
        await stopPlayback();
        const tracks = structuredClone(trackStore.value!.tracks);
        const lanes = structuredClone(takeLaneStore.value!.lanes);
        const firstClip = recordedClips()[0]!;
        const secondClip = tracks.find((track) => track.id === secondTrackId)!.clips[0]!;
        expect(firstClip.startBeat - (firstClip.audioOffsetBeats ?? 0)).toBeCloseTo(11.7, 10);
        expect(secondClip.startBeat - (secondClip.audioOffsetBeats ?? 0)).toBeCloseTo(8, 10);
        expect(firstClip.audioBufferId).not.toBe(secondClip.audioBufferId);
        expect(audioBufferCache.get(firstClip.audioBufferId!)).toBe(first.buffer);
        expect(audioBufferCache.get(secondClip.audioBufferId!)).toBe(second.buffer);
        expect(first.buffer!.length).toBe(16800);
        expect(first.buffer!.getChannelData(0)[0]).toBe(0);
        expect(first.buffer!.getChannelData(0)[16799]).toBe(16799);
        expect(first.buffer!.getChannelData(0)[16800]).toBeUndefined();
        expect(second.buffer!.length).toBe(9600);
        expect(second.buffer!.getChannelData(0)[0]).toBe(100000);
        expect(second.buffer!.getChannelData(0)[9599]).toBe(109599);
        expect(second.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        expect(trackStore.value!.tracks).toEqual(tracks);
        expect(takeLaneStore.value!.lanes).toEqual(lanes);
        await undo();
        expect(recordedClips()).toEqual([firstClip]);
        expectProjectProjection();
        await undo();
        expect(trackStore.value!.tracks.every((track) => track.clips.length === 0)).toBe(true);
        expect(takeLaneStore.value!.lanes).toEqual([]);
        expectProjectProjection();
        reloadSavedRecordingGeometryWithLiveHistory();
        await redo();
        expect(recordedClips()).toEqual([firstClip]);
        expectProjectProjection();
        await redo();
        expect(trackStore.value!.tracks).toEqual(tracks);
        expect(takeLaneStore.value!.lanes).toEqual(lanes);
        expect(audioBufferCache.get(firstClip.audioBufferId!)).toBe(first.buffer);
        expect(audioBufferCache.get(secondClip.audioBufferId!)).toBe(second.buffer);
        expectProjectProjection();
    });

    async function withHeldAutomaticPunch(
        run: (
            gate: PromiseWithResolvers<void>,
            waiting: Promise<{
                clips: ReturnType<typeof recordedClips>;
                takes: ReturnType<typeof lane>['takes'];
                buffer: AudioBuffer | null;
                cached: AudioBuffer | undefined;
                history: string[] | undefined;
            }>
        ) => Promise<void>
    ): Promise<void> {
        transportStore.set({
            ...transportStore.value!,
            isLooping: false,
            isPlaying: true,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 9,
        });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const gate = Promise.withResolvers<void>();
        hardware.flushGate = gate.promise;
        let ticking: Promise<void> | undefined;
        try {
            for (let count = 0; count < 128; count++) {
                ticking = tick();
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (hardware.flushes > 0) {
                    break;
                }
                await ticking;
            }
            expect(hardware.flushes).toBe(1);
            expect(hardware.finalizedAtFlush).toEqual({ active: [], endBeat: 9 });
            let closed = false;
            const waiting = recordingLifecycle.waitUntilRecordingClosed().then(() => {
                closed = true;
                const clips = structuredClone(recordedClips());
                return {
                    clips,
                    takes: structuredClone(lane().takes),
                    buffer: hardware.buffer,
                    cached: clips[0]?.audioBufferId ? audioBufferCache.get(clips[0].audioBufferId) : undefined,
                    history: undoHistoryStore.value?.past.map((entry) =>
                        entry.kind === 'action' ? entry.action.type : entry.kind
                    ),
                };
            });
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(hardware.buffer).toBeNull();
            expect(closed).toBe(false);
            await run(gate, waiting);
        } finally {
            gate.resolve();
            await ticking;
        }
    }

    it('keeps automatic punch closure pending through completed audio settlement', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            gate.resolve();
            const atWake = await waiting;
            expect(atWake.clips).toHaveLength(1);
            expect(atWake.clips[0]!.endBeat).toBeCloseTo(9, 6);
            expect(atWake.takes).toHaveLength(1);
            expect(atWake.takes[0]!.clipId).toBe(atWake.clips[0]!.id);
            expect(atWake.buffer).not.toBeNull();
            expect(atWake.cached).toBe(atWake.buffer);
            expect(atWake.history).toEqual(['commitRecording']);
            expect(recordedClips()).toHaveLength(1);
            expect(recordedClips()[0]!.endBeat).toBeCloseTo(9, 6);
            expect(lane().takes).toHaveLength(1);
            expect(lane().takes[0]!.clipId).toBe(recordedClips()[0]!.id);
            expect(
                undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
            ).toEqual(['commitRecording']);
            expect(transportStore.value?.isRecording).toBe(false);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });

    it('releases automatic punch closure after a rejected audio flush', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            gate.reject(new Error('capture flush failed'));
            const atWake = await waiting;
            expect(atWake.buffer).toBeNull();
            expect(atWake.history).toHaveLength(0);
            expect(hardware.buffer).toBeNull();
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(transportStore.value?.isRecording).toBe(false);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });

    it('does not let a retired punch close its successor after audio settlement', async () => {
        await withHeldAutomaticPunch(async (gate, waiting) => {
            disposePlayheadScheduler();
            transportStore.set({ ...transportStore.value!, playheadPosition: 8, isPlaying: true, isRecording: false });
            playheadPositionRef.current = 8;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 2);
            const successorPunch = schedulerSession.automaticPunch;
            const successorWorker = schedulerSession.worker;
            expect(successorPunch).not.toBeNull();
            expect(schedulerSession.punchRecordingActive).toBe(true);
            gate.resolve();
            await waiting;
            expect(schedulerSession.automaticPunch).toBe(successorPunch);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(schedulerSession.punchRecordingActive).toBe(true);
            expect(transportStore.value?.isRecording).toBe(true);
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            expect(transportStore.value?.isPlaying).toBe(true);
        });
    });

    it('places automatic punch first media on its sounded traversal and retains completed-pass PCM', async () => {
        hardware.deferFirstFrame = true;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        await advanceUntil(() => playheadWrapCountRef.current >= 1);
        const firstFrameBeat = playheadClockRef.beat;
        const firstSeamContextSeconds = schedulerSession.lastLoopSeamAudioTime!;
        const firstWrapTakeIds = new Set(lane().takes.map((take) => take.id));
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        const secondSeamContextSeconds = schedulerSession.lastLoopSeamAudioTime!;
        hardware.now = secondSeamContextSeconds + 0.25;
        await stopPlayback();
        const clip = recordedClips()[0];
        expect(clip).toBeDefined();
        const capturedPass = lane().takes.find(
            (take) =>
                !firstWrapTakeIds.has(take.id) &&
                take.startBeat === 8 &&
                take.endBeat === 12 &&
                take.passDepthSeconds !== undefined
        );
        expect(capturedPass).toBeDefined();
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: capturedPass!.id, startBeat: 8, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((take) => take.regionStartBeat === 8);
        expect(selected).toBeDefined();
        const sourceSeconds = ((selected!.audioOffsetBeats ?? 0) * 60) / 120;
        // Wrap staging names the dying pass, from the first sounded seam
        // to the second. The incoming partial lap is not a staged take.
        const expectedSourceSeconds = firstSeamContextSeconds - hardware.zeroFrame / hardware.sampleRate + 0.1;
        expect(firstFrameBeat).toBeCloseTo(8, 6);
        expect(secondSeamContextSeconds - firstSeamContextSeconds).toBeCloseTo(2, 10);
        // The seam at 51.1 s is heard after sample zero (100 ms latency), so the
        // first recorded frame belongs to the pass that was sounding: one loop earlier.
        expect(clip!.startBeat - (clip!.audioOffsetBeats ?? 0)).toBeCloseTo(firstFrameBeat - 0.2 + 4, 6);
        expect(capturedPass!.sourceOffsetBeats).toBe(2);
        expect(capturedPass!.passDepthSeconds).toBeCloseTo(expectedSourceSeconds, 6);
        expect(sourceSeconds).toBeCloseTo(expectedSourceSeconds, 6);
        const frame = Math.round(sourceSeconds * hardware.sampleRate);
        expect(hardware.buffer!.getChannelData(0)[frame]).toBe(Math.round(expectedSourceSeconds * hardware.sampleRate));
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(recordedClips());
        const committedTakes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(committedClips);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
    });

    // A punch that never wraps stages no pass take to move its clip, so the
    // clip stays on the punch beat while its first captured sample is the
    // beat-10 sample the performer played one hardware latency earlier. The
    // commit must carry that lead-in in the clip's source offset; without it
    // the clip enters its media at sample zero on the punch beat and the take
    // sounds 100 ms late.
    it('commits a non-wrapping punch on its captured media origin instead of its start beat', async () => {
        const tempo = transportStore.value!.tempo;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        // The punch opens on the beat-10 tick, so its sample zero is the
        // beat-10 sample and the 100 ms latency puts the captured media 0.1 s
        // before the punch: 4.9 s at the 120 BPM governing beat 10.
        expect(hardware.zeroFrame).toBe(Math.round(50 * hardware.sampleRate));

        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip).toBeDefined();
        expect(clip.startBeat).toBeCloseTo(10, 10);
        // The offset is the lead-in before the punch in the unit the readers
        // seek in: 0.1 s of media at the tempo governing the clip start.
        expect(clip.audioOffsetBeats).toBeCloseTo(0.2, 10);
        const playedOriginSeconds =
            secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, tempo) -
            (60 * (clip.audioOffsetBeats ?? 0)) / tempo;
        expect(playedOriginSeconds).toBeCloseTo(5 - hardware.latencySeconds, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        // Playback enters the file past the captured pre-punch lead instead of
        // replaying that lead from the punch beat, which is what sounds late.
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0.1, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    // A punch that never wraps keeps its clip on its punch-anchored start beat
    // and aligns the captured content inside it through audioOffsetBeats. The
    // seek is the punch-in boundary on the capture clock minus the first
    // captured frame time plus the established latency advance, converted at
    // the flat tempo governing the clip's start beat — the unit the readers
    // seek in. The first frame can arrive on either side of that boundary: a
    // late frame opens silence before source sample 0; an early frame (or the
    // latency advance) skips the printed lead. The clip's end follows the
    // established latency-compensated last captured frame, never past the
    // punch-out marker.
    it.each([
        {
            caseName: 'a first frame early by the latency advance',
            zeroFrameSeconds: 50,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedOffsetBeats: 0.2,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0.1,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.9,
        },
        {
            caseName: 'a first frame late beyond the latency advance',
            zeroFrameSeconds: 50.2,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedOffsetBeats: -0.2,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0,
            expectedLeadingSilenceSeconds: 0.1,
            expectedDurationSeconds: 1.8,
        },
        {
            caseName: 'a first frame late with zero latency advance',
            zeroFrameSeconds: 50.2,
            latency: { base: 0, output: 0, track: 0 },
            expectedOffsetBeats: -0.4,
            expectedEndBeat: 14,
            expectedSourceSeconds: 0,
            expectedLeadingSilenceSeconds: 0.2,
            expectedDurationSeconds: 1.8,
        },
        {
            caseName: 'a first frame before the boundary beyond the latency advance',
            zeroFrameSeconds: 49.9,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedOffsetBeats: 0.4,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0.2,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.9,
        },
    ])('latency-aligns a non-wrapping punch with $caseName through the completion receipt', async (scenario) => {
        hardware.latencySeconds = scenario.latency.base;
        hardware.outputLatency = scenario.latency.output;
        hardware.trackLatency = scenario.latency.track;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        hardware.deferFirstFrame = true;
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        // The completed session's receipt — not promise resolution — carries
        // the first captured frame's audio-context time.
        expect(hardware.zeroFrame).toBe(0);
        hardware.zeroFrame = Math.round(scenario.zeroFrameSeconds * hardware.sampleRate);
        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(10, 10);
        expect(clip.endBeat).toBeCloseTo(scenario.expectedEndBeat, 10);
        expect(clip.audioOffsetBeats).toBeCloseTo(scenario.expectedOffsetBeats, 10);
        expect(transportStore.value?.punchInBeat).toBe(10);
        expect(transportStore.value?.punchOutBeat).toBe(14);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const source = hardware.sourceStarts[0]!;
        expect(source.sourceSeconds).toBeCloseTo(scenario.expectedSourceSeconds, 10);
        expect(source.contextSeconds).toBeCloseTo(
            hardware.now + scenario.latency.track + scenario.expectedLeadingSilenceSeconds,
            10
        );
        expect(source.durationSeconds).toBeCloseTo(scenario.expectedDurationSeconds, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('converts a punched take offset at the flat tempo governing its start beat', async () => {
        tempoMapStore.set({
            changes: [
                { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slower', beat: 8, tempo: 60, curve: 'instant' },
            ],
        });
        hardware.latencySeconds = 0.1;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        hardware.zeroFrame = Math.round(50.2 * hardware.sampleRate);
        await advanceUntil(() => hardware.now >= 54);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(10, 10);
        expect(clip.endBeat).toBeCloseTo(13.9, 10);
        // −0.2 s of boundary-minus-capture displacement plus the 0.1 s latency
        // advance leaves a −0.1 beat seek: the flat 60 BPM at beat 10, not the
        // 120 BPM base or an integral across the map.
        expect(clip.audioOffsetBeats).toBeCloseTo(-0.1, 10);
        expect(transportStore.value?.punchInBeat).toBe(10);
        expect(transportStore.value?.punchOutBeat).toBe(14);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0, 10);
        expect(hardware.sourceStarts[0]!.contextSeconds).toBeCloseTo(hardware.now + 0.1, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(3.8, 10);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual' as const, startBeat: 9.8, offsetBeats: 0, offsetStored: false },
        { route: 'punch' as const, startBeat: 10, offsetBeats: 0.2, offsetStored: true },
    ])('$route records the same mocked capture timing with the same content alignment', async (scenario) => {
        hardware.latencySeconds = 0.1;
        transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 50;
        playheadPositionRef.current = 10;
        if (scenario.route === 'punch') {
            transportStore.set({ ...transportStore.value!, isPlaying: false });
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true });
        } else {
            toggleRecording();
        }
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(scenario.startBeat, 10);
        expect(clip.audioOffsetBeats === undefined).toBe(!scenario.offsetStored);
        expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(scenario.offsetBeats, 10);
        // The same capture timing enters its media at the same beat and
        // ends on the same last captured frame: the punch route keeps the
        // clip on its punch-in anchor and expresses the lead as a source
        // offset, the manual route opens the clip at the media origin.
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(9.8, 10);
        expect(clip.endBeat).toBeCloseTo(13.8, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const clips = structuredClone(recordedClips());
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual', observation: 'scheduler' },
        { route: 'punch', observation: 'scheduler' },
        { route: 'manual', observation: 'terminal' },
        { route: 'punch', observation: 'terminal' },
    ] as const)(
        '$route retains a sounded seam through a tempo edit before its $observation observation',
        async ({ route, observation }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            // Chronological producer publication: the seam sounds, then PCM starts,
            // then the real Command edits tempo, all before the next scheduler tick.
            hardware.now = 51.125;
            hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
            hardware.now = 51.15;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (observation === 'scheduler') {
                await tick(0.01);
            }
            hardware.now = 51.4;
            await stopPlayback();
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            const clip = clips[0]!;
            const origin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            // A seam still within the input latency did not sound before sample
            // zero, so the origin stays in the pass that was sounding then.
            expect(origin).toBeCloseTo(5.925, 10);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );

    it.each([
        { route: 'manual', publication: 'pending', firstFrame: 51.2, origin: 8.06 },
        { route: 'punch', publication: 'pending', firstFrame: 51.2, origin: 8.06 },
        { route: 'manual', publication: 'torn', firstFrame: 51.2, origin: 8.06 },
        { route: 'punch', publication: 'torn', firstFrame: 51.2, origin: 8.06 },
        { route: 'manual', publication: 'pending', firstFrame: 51.155, origin: 5.955 },
        { route: 'punch', publication: 'torn', firstFrame: 51.155, origin: 5.955 },
    ] as const)(
        '$route places $publication PCM at $firstFrame across a sounded seam and tempo adoption',
        async ({ route, publication, firstFrame, origin }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.tornFirstFrame = publication === 'torn';
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            hardware.now = 51.15;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (firstFrame < 51.16) {
                hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            }
            await tick(0.01);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            await tick(0.05);
            hardware.now = 51.4;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            // The browser adopts tempo when its scheduler cuts the old look-ahead
            // at 51.16. Beat 8.12 then advances at 60 BPM to 8.16 at sample zero;
            // captured 100 ms latency puts media at 8.06. Earlier PCM keeps its map.
            expect(mediaOrigin).toBeCloseTo(origin, 10);
            const expectedStart = route === 'punch' ? 8 : Math.min(origin, 8);
            expect(clip.startBeat).toBeCloseTo(expectedStart, 10);
            expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(expectedStart - origin, 10);
            expect(hardware.buffer!.duration).toBeCloseTo(51.4 - firstFrame, 10);
            expectProjectProjection();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            await undo();
            expect(recordedClips()).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );

    it.each(['manual', 'punch'] as const)(
        '%s places delayed admission after tempo adoption tied to the sounded seam',
        async (route) => {
            hardware.now = 51;
            let admit!: () => void;
            hardware.admissionGate = new Promise<void>((resolve) => {
                admit = resolve;
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
            }
            await tick(0.01);
            await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
            expect(activeRecordingRef.current).toHaveLength(route === 'manual' ? 0 : 1);
            expect(hardware.zeroFrame).toBe(0);
            expect(hardware.correlation).toBeNull();
            expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            await tick(0.09);
            expect(hardware.now).toBe(51.1);
            expect(playheadClockRef.beat).toBeCloseTo(8, 10);
            hardware.now = 51.2;
            admit();
            await vi.waitFor(() => expect(hardware.correlation).not.toBeNull(), { interval: 1 });
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(hardware.zeroFrame).toBe(2457600);
            hardware.now = 51.4;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            expect(mediaOrigin).toBeCloseTo(8, 10);
            expect(clip.startBeat).toBeCloseTo(8, 10);
            expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(0, 10);
            expect(hardware.buffer!.duration).toBeCloseTo(0.2, 10);
            expect(hardware.buffer!.length).toBe(9600);
            expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
            expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
            expectProjectProjection();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes.flatMap((row) => row.takes)).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
        }
    );

    it.each([
        { firstFrame: 51.15, originSeconds: 5.95, owner: 'current' },
        { firstFrame: 51.25, originSeconds: 8.05, owner: 'current' },
        { firstFrame: 51.35, originSeconds: 16.15, owner: 'current' },
        { firstFrame: 51.35, originSeconds: 16.15, owner: 'replaced' },
    ] as const)(
        'selects the eligible queued tied epoch for first PCM at $firstFrame with its $owner owner',
        async ({ firstFrame, originSeconds, owner }) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.hideFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 11.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
            expect(hardware.zeroFrame).toBe(0);

            // Exercise the real observer's queued-consumer contract. These tied
            // anchors are dated occurrences, not distinct scheduler ticks.
            hardware.now = 51.1;
            recordingLifecycle.observeCaptureClock(8, 51.1, true, undefined, 4);
            hardware.now = 51.2;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            recordingLifecycle.observeCaptureClock(8, 51.1, true, 51.2, 8);
            hardware.now = 51.3;
            await executeAppAction({ type: 'setTempo', payload: { bpm: 30 } }, { skipUndo: true });
            recordingLifecycle.observeCaptureClock(8, 51.1, true, 51.3, 16);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            hardware.now = 51.4;
            let releaseFlush = () => {};
            if (owner === 'replaced') {
                hardware.flushGate = new Promise<void>((resolve) => {
                    releaseFlush = resolve;
                });
            } else {
                hardware.hideFirstFrame = false;
                recordingLifecycle.observeCaptureClock(8, 51.4, false);
            }
            hardware.now = 51.5;
            const stopping = stopPlayback();
            let successor: { tracks: string; takeLanes: string } | undefined;
            if (owner === 'replaced') {
                await vi.waitFor(() => expect(hardware.flushes).toBe(1), { interval: 1 });
                flushAutomergeStorageWrites();
                replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                const root = getCrdtDoc<Project>('root')!;
                successor = { tracks: JSON.stringify(root.tracks), takeLanes: JSON.stringify(root.takeLanes) };
                hardware.hideFirstFrame = false;
                releaseFlush();
            }
            await stopping;
            const frameCount = Math.round((51.5 - firstFrame) * hardware.sampleRate);
            expect(hardware.buffer!.length).toBe(frameCount);
            expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
            expect(hardware.buffer!.getChannelData(0)[frameCount - 1]).toBe(frameCount - 1);
            expect(hardware.buffer!.getChannelData(0)[frameCount]).toBeUndefined();
            if (owner === 'replaced') {
                expect(JSON.stringify(getCrdtDoc<Project>('root')!.tracks)).toBe(successor!.tracks);
                expect(JSON.stringify(getCrdtDoc<Project>('root')!.takeLanes)).toBe(successor!.takeLanes);
                expect(undoHistoryStore.value?.past).toEqual([]);
                expect(notifyUser).toHaveBeenCalledWith(
                    'Recording stopped — the project switched branches while the take was finishing, so it was not kept.',
                    'warning'
                );
                expectProjectProjection();
                return;
            }
            const clips = structuredClone(recordedClips());
            const takes = structuredClone(lane().takes);
            const clip = clips[0]!;
            const clipTempo = resolveTempoAtBeat({
                changes: tempoMapStore.value!.changes,
                beat: clip.startBeat,
                defaultTempo: 30,
            });
            const mediaOriginSeconds =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 30) -
                ((clip.audioOffsetBeats ?? 0) * 60) / clipTempo;
            expect(mediaOriginSeconds).toBeCloseTo(originSeconds, 10);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            await undo();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(recordedClips()).toEqual(clips);
            expect(lane().takes).toEqual(takes);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            expectProjectProjection();
        }
    );

    it('keeps pending PCM on the sounded seam when an optimistic tempo command aborts before adoption', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        toggleRecording();
        await tick(0.01);
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        const handlers = getTransportHandlers();
        const setTempoHandler = handlers.setTempo;
        if (setTempoHandler.previewExecution !== 'isolated-project') {
            throw new Error('Expected synchronous project tempo write');
        }
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap({
            ...handlers,
            setTempo: {
                ...setTempoHandler,
                execute: (action) => {
                    setTempoHandler.execute(action);
                    expect(transportStore.value?.tempo).toBe(60);
                    throw new Error('Refuse optimistic tempo before commit');
                },
            },
        });
        hardware.now = 51.15;
        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true })).rejects.toThrow(
            'Refuse optimistic tempo before commit'
        );
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(handlers);
        expect(transportStore.value?.tempo).toBe(120);
        await tick(0.01);
        hardware.zeroFrame = Math.round(51.2 * hardware.sampleRate);
        await tick(0.05);
        hardware.now = 51.4;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(8, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it.each([1, 3])('places manual PCM whose first frame arrives after %s rolling loop wraps', async (wraps) => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadWrapCountRef.current >= wraps);
        const firstFrameBeat = playheadClockRef.beat;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= wraps + 1);
        await stopPlayback();
        const [clip] = recordedClips();
        expect(clip).toBeDefined();
        // At 120 BPM, sample zero starts 0.2 beat before the published
        // post-wrap position; the 100 ms latency puts the performed sound in
        // the pass that was sounding: one loop (4 beats) earlier.
        const firstMediaBeat = clip!.startBeat - (clip!.audioOffsetBeats ?? 0);
        expect(firstMediaBeat).toBeCloseTo(firstFrameBeat - 0.2 + 4, 6);
        expectProjectProjection();
        expect(lane().takes.every((take) => take.passDepthSeconds === undefined || take.passDepthSeconds >= 0)).toBe(
            true
        );
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(recordedClips());
        const committedTakes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(committedClips);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
        const capturedPass = lane().takes.find((take) => take.startBeat === 8)!;
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: capturedPass.id, startBeat: 8, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((take) => take.regionStartBeat === 8)!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(0.075, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(3600);
    });

    it.each(['manual', 'punch'] as const)(
        '%s places pre-PCM tempo edits on the effective sounded traversal',
        async (route) => {
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadPositionRef.current = 11.8;
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 11.8 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                startPlayheadScheduler();
                await tick(0.01);
            } else {
                toggleRecording();
            }
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            if (route === 'manual') {
                startPlayheadScheduler();
            }
            await advanceUntil(() => playheadWrapCountRef.current >= 1);
            const seam = schedulerSession.lastLoopSeamAudioTime!;
            hardware.zeroFrame = Math.round((seam + 0.05) * hardware.sampleRate);
            await tick(0.05);
            hardware.latencySeconds = 0.7;
            await advanceUntil(() => playheadWrapCountRef.current >= 2);
            hardware.now = schedulerSession.lastLoopSeamAudioTime! + 0.25;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaOrigin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) - (clip.audioOffsetBeats ?? 0);
            expect(mediaOrigin).toBeCloseTo(route === 'manual' ? 6.05 : 11.95, 10);
            const fullPass = lane().takes.find((take) => take.startBeat === 8 && take.endBeat === 12)!;
            expect(fullPass).toBeDefined();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: {
                        trackId: TRACK_ID,
                        takeId: fullPass.id,
                        startBeat: 8,
                        endBeat: 12,
                    },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 8
            )!;
            expect(selected.audioOffsetBeats).toBeCloseTo(0.05, 10);
            expect(
                hardware.buffer!.getChannelData(0)[Math.round(selected.audioOffsetBeats! * hardware.sampleRate)]
            ).toBe(2400);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            const takes = structuredClone(lane().takes);
            const clips = structuredClone(recordedClips());
            await undo();
            expect(recordedClips()).toEqual([]);
            expectProjectProjection();
            await redo();
            expect(lane().takes).toEqual(takes);
            expect(recordedClips()).toEqual(clips);
            expectProjectProjection();
        }
    );

    it('places first PCM after a rolling tempo edit before any loop seam', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        await tick();
        hardware.zeroFrame = Math.round(51.1 * hardware.sampleRate);
        await tick();
        hardware.now = 51.3;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(10, 10);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.length).toBe(9600);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });

    it('keeps a first PCM frame that precedes the first observed tempo edit in its sounded epoch', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        startPlayheadScheduler();
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        hardware.zeroFrame = Math.round(51.05 * hardware.sampleRate);
        hardware.now = 51.06;
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        await tick(0.0025);
        hardware.now = 51.3;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(4.95, 10);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.length).toBe(12000);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });

    it('replans an unsounded seam for a genuine base tempo edit with a value-equal map', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        tempoMapStore.set({ changes: [] });
        await tick(0.05);
        expect(schedulerSession.pendingSeam).toBeNull();
        expect(playheadWrapCountRef.current).toBe(0);
        await tick(0.04);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeGreaterThan(51.13);
        expect(playheadWrapCountRef.current).toBe(0);
    });

    it('bounds a completed pass by its PCM when the incoming lap contains no captured frames', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadPositionRef.current = 10;
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 51.5625);
        hardware.zeroFrame = Math.round(51.6 * hardware.sampleRate);
        await advanceUntil(() => playheadWrapCountRef.current >= 1);
        hardware.captureEndSeconds = 52;
        hardware.now = 52.2;
        await stopPlayback();
        expect(hardware.buffer!.duration).toBeCloseTo(0.4, 10);
        const pass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(pass.startBeat).toBeCloseTo(11, 10);
        expect(pass.endBeat).toBeCloseTo(11.8, 10);
        expect(pass.passSourceEndSeconds).toBeCloseTo(0.4, 10);
        expect(lane().takes.filter((take) => take.passDepthSeconds !== undefined)).toHaveLength(1);
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: {
                    trackId: TRACK_ID,
                    takeId: pass.id,
                    startBeat: 11,
                    endBeat: 12,
                },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (entry) => entry.regionStartBeat === 11
        )!;
        expect(selected.regionEndBeat).toBeCloseTo(11.8, 10);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(11, 11.8, 11, new Set(), new Set(), [], { ...transportStore.value!, isLooping: false });
        expect(hardware.sourceStarts[0]?.sourceSeconds).toBe(0);
        expect(hardware.sourceStarts[0]?.durationSeconds).toBeCloseTo(0.4, 10);
        const lastFrame =
            Math.round(((selected.audioOffsetBeats ?? 0) / 2 + (11.8 - 11) / 2) * hardware.sampleRate) - 1;
        expect(lastFrame).toBe(hardware.buffer!.length - 1);
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });

    it.each([60, 240])(
        'retains the source ending and intended carrier after a real %s BPM edit before Stop',
        async (tempo) => {
            hardware.now = 51;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadPositionRef.current = 10;
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const soundedBoundary = schedulerSession.pendingSeam!.seamAudioTime;
            await advanceUntil(() => hardware.now >= soundedBoundary);
            const completedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            await executeAppAction({ type: 'setTempo', payload: { bpm: tempo } }, { skipUndo: true });
            await tick(0.0625);
            await advanceUntil(
                () => playheadPositionRef.current >= 8.2 && hardware.now > soundedBoundary + hardware.latencySeconds
            );
            await stopPlayback();
            const completed = lane().takes.find((take) => take.id === completedId)!;
            expect(completed.passDepthSeconds).toBeCloseTo(0.1, 10);
            expect(completed.passSourceEndSeconds).toBeCloseTo(1.1, 10);
            const incoming = lane().takes.find(
                (take) => take.id !== completedId && take.passDepthSeconds !== undefined
            )!;
            expect(incoming.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(incoming.passSourceEndSeconds!).toBeGreaterThan(incoming.passDepthSeconds!);
            expect(completed.endBeat).toBeLessThanOrEqual(12);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: completed.id, startBeat: 10, endBeat: 16 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            expect(selected.regionEndBeat).toBeCloseTo(Math.min(12, 10 + tempo / 60), 10);
            const sourceEnd =
                ((selected.audioOffsetBeats ?? 0) * 60) / tempo +
                ((selected.regionEndBeat - selected.regionStartBeat) * 60) / tempo;
            expect(sourceEnd).toBeLessThanOrEqual(completed.passSourceEndSeconds! + 1e-10);
            expect(hardware.buffer!.getChannelData(0)[52799]).toBe(52799);
            expect(recordedClips()[0]!.endBeat).toBeLessThanOrEqual(12);
            const takes = structuredClone(lane().takes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await undo();
            await redo();
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: completed.id, startBeat: 10, endBeat: 16 },
                },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'trimClipEnd', payload: { clipId: recordedClips()[0]!.id, newEndBeat: 16 } },
                { skipUndo: true }
            );
            const revealed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            const revealedEnd =
                ((revealed.audioOffsetBeats ?? 0) * 60) / tempo +
                ((revealed.regionEndBeat - revealed.regionStartBeat) * 60) / tempo;
            expect(revealedEnd).toBeCloseTo(1.1, 10);
            expect(lane().takes.find((take) => take.id === completedId)?.passSourceEndSeconds).toBeCloseTo(1.1, 10);
        }
    );

    it('places manual PCM whose first frame arrives after a sounded seam between the last tick and Stop', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        expect(playheadWrapCountRef.current).toBe(0);
        hardware.now = 51.125;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        hardware.now = 51.375;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(11.85, 10);
        expectProjectProjection();
    });

    it('keeps the captured tail when Stop precedes a planned seam between scheduler ticks', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
        hardware.now = 51.09;
        await stopPlayback();

        expect(hardware.buffer!.length).toBe(4320);
        expect(hardware.buffer!.duration).toBeCloseTo(0.09, 10);
        const clip = recordedClips()[0]!;
        // The only planned wrap take never sounded, so it does not pull the
        // clip back to the loop start; the one-beat minimum extends its clip
        // extent past the captured tail, which the pass take keeps at 11.98.
        expect(clip.startBeat).toBeCloseTo(11.8, 10);
        expect(clip.endBeat).toBeCloseTo(12.8, 10);
        const takes = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(takes).toHaveLength(1);
        expect(takes[0]!.id).toBe(plannedId);
        expect(takes[0]!.endBeat).toBeCloseTo(11.98, 10);
        expect(takes[0]!.passDepthSeconds).toBe(0);
        expect(takes[0]!.passSourceEndSeconds).toBeCloseTo(0.09, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(11.8, 12, 11.8, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.09, 10);
        const lastFrame = Math.round(hardware.sourceStarts[0]!.durationSeconds * hardware.sampleRate) - 1;
        expect(lastFrame).toBe(4319);
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(4319);
        expectProjectProjection();
    });

    it.each([51.99, 52, 52.01])('does not hear a future rendered wrap before output Stop at %s', async (stopTime) => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativePresentationLead = 0.125;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 51.875);
        hardware.now = stopTime;
        await stopPlayback();
        const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(placed).toHaveLength(stopTime <= 52 ? 1 : 2);
        const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
        expect(first.passSourceEndSeconds).toBeCloseTo(Math.min(stopTime, 52) - 51, 10);
        expect(first.endBeat).toBeCloseTo(Math.min(12, 10 + (stopTime - 51) * 2), 10);
        if (stopTime > 52) {
            const incoming = placed.find((take) => take.id !== first.id)!;
            expect(incoming.passDepthSeconds).toBeCloseTo(1, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(1.01, 10);
        }
        expect(hardware.buffer!.length).toBe(Math.round((stopTime - 51) * 48000));
        expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
        expectProjectProjection();
    });

    it('keeps pending native PCM until dated admission, without a provisional browser origin', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeTimingUnavailable = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0];
        const originalTake = lane().takes[0]!.id;
        startPlayheadScheduler();
        await tick(0.125);
        hardware.nativeTimingUnavailable = false;
        await tick(0.125);
        hardware.now = 51.5;
        await stopPlayback();
        expect(recordedClips()[0]).toMatchObject({ id: clipId, startBeat: 10, endBeat: 11, muted: false });
        expect(lane().takes[0]!.id).toBe(originalTake);
        expect(hardware.buffer!.length).toBe(24000);
        expect(hardware.buffer!.getChannelData(0)[23999]).toBe(23999);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual', recoversAt: 52.25, boundaries: 1 },
        { route: 'punch', recoversAt: 52.25, boundaries: 1 },
        { route: 'manual', recoversAt: 54.25, boundaries: 2 },
        { route: 'punch', recoversAt: 54.25, boundaries: 2 },
    ] as const)(
        '$route admits initial pending PCM after $boundaries sounded native wraps',
        async ({ route, recoversAt, boundaries }) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            if (route === 'manual') {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTake = lane().takes[0]!.id;
            await advanceUntil(() => hardware.now >= recoversAt);
            hardware.nativeTimingUnavailable = false;
            await tick(0.0625);
            hardware.now = recoversAt + 0.25;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes).toHaveLength(boundaries + 1);
            expect(lane().takes.some((take) => take.id === originalTake)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(lane().takes.length);
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            const firstEnd = 52 - hardware.zeroFrame / hardware.sampleRate;
            expect(passes[0]!.startBeat).toBeCloseTo(route === 'manual' ? 10 : 10.125, 10);
            expect(passes[0]!.passDepthSeconds).toBe(0);
            expect(passes[0]!.passSourceEndSeconds).toBeCloseTo(firstEnd, 10);
            for (let index = 1; index < passes.length; index++) {
                expect(passes[index]!.passDepthSeconds).toBeCloseTo(firstEnd + (index - 1) * 2, 10);
                expect(passes[index]!.passSourceEndSeconds).toBeCloseTo(
                    index === boundaries ? hardware.buffer!.duration : firstEnd + index * 2,
                    10
                );
            }
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expectProjectProjection();
        }
    );

    it.each([1, 3])(
        'retains %s native wraps when initial dating and the first-frame publication arrive separately',
        async (wraps) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.5);
            hardware.nativeTimingUnavailable = false;
            const lastSeam = 52 + (wraps - 1) * 2;
            await advanceUntil(() => hardware.now >= lastSeam + 0.25);
            hardware.now = lastSeam + 0.375;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(recordedClips()[0]!.id).toBe(clipId);
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(lane().takes.length);
            expect(passes).toHaveLength(wraps + 1);
            const terminalSourceEnd = lastSeam + 0.375 - 51;
            expect(hardware.buffer!.length).toBe(Math.round((terminalSourceEnd + 0.5) * hardware.sampleRate));
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            for (let index = 0; index < passes.length; index++) {
                const take = passes[index]!;
                const sourceStart = index === 0 ? 0 : 1 + (index - 1) * 2;
                const sourceEnd = index === wraps ? terminalSourceEnd : 1 + index * 2;
                expect(take.passDepthSeconds).toBe(sourceStart);
                expect(take.passSourceEndSeconds).toBe(sourceEnd);
                await executeAppAction(
                    {
                        type: 'setCompRegion',
                        payload: {
                            trackId: TRACK_ID,
                            takeId: take.id,
                            startBeat: take.startBeat,
                            endBeat: take.endBeat,
                        },
                    },
                    { skipUndo: true }
                );
                hardware.sourceStarts = [];
                scheduleAudioClips(take.startBeat, take.endBeat, take.startBeat, new Set(), new Set(), [], {
                    ...transportStore.value!,
                    isLooping: false,
                });
                expect(hardware.sourceStarts[0]!.sourceSeconds).toBe(sourceStart);
                expect(hardware.sourceStarts[0]!.durationSeconds).toBe(sourceEnd - sourceStart);
                expect(hardware.buffer!.getChannelData(0)[Math.round(sourceStart * hardware.sampleRate)]).toBe(
                    Math.round(sourceStart * hardware.sampleRate)
                );
            }
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );

    it.each(['manual', 'punch'] as const)(
        '%s materializes a sounded wrap when its first native date and sample zero arrive after that wrap',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            if (route === 'manual') {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            await advanceUntil(() => hardware.now >= 52.25);
            hardware.nativeTimingUnavailable = false;
            await tick();
            // Re-observing this native occurrence cannot create another pass.
            await tick(0);
            hardware.now = 52.5;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            const firstEnd = 52 - hardware.zeroFrame / 48000;
            const terminalEnd = 52.5 - hardware.zeroFrame / 48000;
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(passes).toHaveLength(2);
            expect(passes[0]).toMatchObject({ passDepthSeconds: 0, passSourceEndSeconds: firstEnd });
            expect(passes[1]).toMatchObject({
                startBeat: 8,
                passDepthSeconds: firstEnd,
                passSourceEndSeconds: terminalEnd,
            });
            expect(hardware.buffer!.length).toBe(Math.round((terminalEnd + 0.5) * 48000));
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: {
                        trackId: TRACK_ID,
                        takeId: passes[1]!.id,
                        startBeat: 8,
                        endBeat: 9,
                    },
                },
                { skipUndo: true }
            );
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(8, 9, 8, new Set(), new Set(), [], { ...transportStore.value!, isLooping: false });
            const incomingSources = hardware.sourceStarts.filter((source) => source.sourceSeconds === firstEnd);
            expect(incomingSources, JSON.stringify(hardware.sourceStarts)).toHaveLength(1);
            expect(incomingSources[0]!.contextSeconds).toBe(hardware.now);
            for (const adjacent of hardware.sourceStarts.filter((source) => source !== incomingSources[0])) {
                expect(adjacent.contextSeconds).toBeGreaterThanOrEqual(hardware.now + 0.5);
            }
            expect(incomingSources[0]!.sourceSeconds).toBe(firstEnd);
            expect(incomingSources[0]!.durationSeconds).toBe(0.5);
            expect(hardware.buffer!.getChannelData(0)[Math.round(firstEnd * 48000)]).toBe(Math.round(firstEnd * 48000));
            expect(hardware.buffer!.getChannelData(0)[Math.round(terminalEnd * 48000) - 1]).toBe(
                Math.round(terminalEnd * 48000) - 1
            );
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clip = recordedClips()[0];
            await undo();
            expect(recordedClips()).toHaveLength(0);
            await redo();
            expect(recordedClips()[0]).toEqual(clip);
            expectProjectProjection();
        }
    );

    it.each([
        { case: 'beyond the last date with local output timing', lastDate: 51.625, localTiming: true, muted: true },
        { case: 'beyond the last date without local output timing', lastDate: 51.625, localTiming: false, muted: true },
        { case: 'within the last date without local output timing', lastDate: 52, localTiming: false, muted: false },
    ])('closes Stop $case after native presentation stamps disappear', async ({ lastDate, localTiming, muted }) => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const ensureDurable = vi.spyOn(audioBufferCache, 'ensureDurable');
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        startPlayheadScheduler();
        hardware.now = 51.625;
        hardware.nativePresentationLead = lastDate - hardware.now;
        expect(recordingLifecycle.readNativeCaptureClock()).toMatchObject({
            carrier: 'native',
            status: 'available',
            snapshot: { contextSeconds: lastDate },
        });

        hardware.nativeStampUnavailable = true;
        hardware.outputTimestampUnavailable = !localTiming;
        hardware.now = 51.875;
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip).toMatchObject({ id: clipId, muted, startBeat: muted ? 0 : 10, endBeat: muted ? 1.75 : 11.75 });
        const pcm = audioBufferCache.get(clip.audioBufferId!);
        expect(pcm?.length).toBe(42000);
        expect(pcm?.getChannelData(0)[41999]).toBe(41999);
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith(
            expect.stringContaining('timing could not be verified'),
            'warning'
        );
        const recoveryNotices = vi
            .mocked(notifyUser)
            .mock.calls.filter(([message]) => message.includes('kept as a muted recording'));
        expect(recoveryNotices).toHaveLength(muted ? 1 : 0);
        const expectedDurabilityCalls = muted ? [[[clip.audioBufferId], undefined]] : [];
        expect(ensureDurable.mock.calls).toEqual(expectedDurabilityCalls);
        const durableReceipt = expect.objectContaining({ status: 'durable' });
        const expectedDurabilityResults = muted ? [{ type: 'fulfilled', value: durableReceipt }] : [];
        expect(ensureDurable.mock.settledResults).toEqual(expectedDurabilityResults);
        expectProjectProjection();
    });

    const recoveredPlacement = { muted: true, endBeat: 1.75, audioOffsetBeats: 0 };
    it.each([
        { admission: 'dated', dating: 'lost', placement: recoveredPlacement },
        {
            admission: 'dated',
            dating: 'advancing',
            placement: { muted: false, endBeat: expect.closeTo(1.65, 10), audioOffsetBeats: expect.closeTo(0.1, 10) },
        },
        { admission: 'pending', dating: 'lost', placement: recoveredPlacement },
    ] as const)(
        'keeps a punch opened before beat zero ($admission at admission, $dating at Stop)',
        async ({ admission, dating, placement }) => {
            vi.stubGlobal('indexedDB', new IDBFactory());
            vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
            const ensureDurable = vi.spyOn(audioBufferCache, 'ensureDurable');
            hardware.now = 51;
            hardware.latencySeconds = 0.025;
            // Native has rendered beat zero, but it is still 25 ms from presentation.
            hardware.nativeTimingUnavailable = admission === 'pending';
            hardware.nativePresentationLead = 0.025;
            hardware.nativeCursorBeat = (now) => Math.max(0, (now - 51.025) * 2);
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 0 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 4 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 0 });
            playheadClockRef.beat = 0;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 0;
            startPlayheadScheduler();
            await tick(0);
            expect(hardware.starts).toBe(1);
            expect(hardware.zeroFrame).toBe(51 * hardware.sampleRate);
            const clipId = activeRecordingRef.current[0]!;
            const rawTake = getCrdtDoc<Project>('root')
                ?.takeLanes.lanes.find((row) => row.trackId === TRACK_ID)
                ?.takes.find((take) => take.clipId === clipId);
            expect(rawTake).toBeDefined();

            hardware.now = 51.375;
            hardware.nativeTimingUnavailable = false;
            if (admission === 'pending') {
                await tick(0);
            }
            flushAutomergeStorageWrites();
            expect(lane().takes).toMatchObject([{ id: rawTake!.id, clipId, startBeat: 0, endBeat: 0 }]);
            expect(recordingLifecycle.readNativeCaptureClock()).toMatchObject({
                carrier: 'native',
                status: 'available',
                snapshot: { contextSeconds: 51.4 },
            });
            hardware.nativeStampUnavailable = dating === 'lost';
            hardware.now = 51.875;
            await stopPlayback();

            const clip = recordedClips()[0]!;
            expect(clip).toMatchObject({ id: clipId, startBeat: 0, ...placement });
            expect(clip.audioBufferId).toEqual(expect.any(String));
            const pcm = audioBufferCache.get(clip.audioBufferId!);
            expect(pcm).toBe(hardware.buffer);
            expect(pcm?.length).toBe(42000);
            expect(pcm?.getChannelData(0)[0]).toBe(0);
            expect(pcm?.getChannelData(0)[41999]).toBe(41999);
            expect(lane().takes).toEqual([
                { id: rawTake!.id, clipId, name: 'Take 1', startBeat: 0, endBeat: clip.endBeat, selected: false },
            ]);
            const recoveryNotices = vi
                .mocked(notifyUser)
                .mock.calls.filter(([message]) => message.includes('kept as a muted recording'));
            const recoveryNotice = [
                'Audio kept as a muted recording. Align it before playback, then save your project.',
                'warning',
            ];
            const expectedNotices = placement.muted ? [recoveryNotice] : [];
            expect(recoveryNotices).toEqual(expectedNotices);
            const expectedDurabilityCalls = placement.muted ? [[[clip.audioBufferId], undefined]] : [];
            expect(ensureDurable.mock.calls).toEqual(expectedDurabilityCalls);
            const durableReceipt = expect.objectContaining({ status: 'durable' });
            const expectedDurabilityResults = placement.muted ? [{ type: 'fulfilled', value: durableReceipt }] : [];
            expect(ensureDurable.mock.settledResults).toEqual(expectedDurabilityResults);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            reloadSavedRecordingGeometryWithLiveHistory();
            expect(recordedClips()).toEqual([clip]);
        }
    );

    it('keeps full PCM muted when only a later edited epoch can be dated', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeStampUnavailable = true;
        hardware.hideFirstFrame = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        const originalTakeId = lane().takes[0]!.id;
        startPlayheadScheduler();
        await tick(0.25);
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 9, endBeat: 12 } }, { skipUndo: true });
        hardware.nativeStampUnavailable = false;
        await tick();
        hardware.now = 51.5;
        await stopPlayback();
        expect(recordedClips()[0]).toMatchObject({
            id: clipId,
            startBeat: 0,
            endBeat: 1,
            muted: true,
            audioOffsetBeats: 0,
        });
        expect(lane().takes).toHaveLength(1);
        expect(lane().takes[0]).toMatchObject({ id: originalTakeId, startBeat: 0, endBeat: 1 });
        expect(lane().takes[0]).not.toHaveProperty('passDepthSeconds');
        expect(hardware.buffer!.length).toBe(24000);
        expect(hardware.buffer!.getChannelData(0)[23999]).toBe(23999);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expectProjectProjection();
    });

    it.each(['loop edit', 'locate'] as const)(
        'materializes retained native geometry across a %s after sample zero but before its publication',
        async (change) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.5);
            hardware.nativeTimingUnavailable = false;
            await advanceUntil(() => hardware.now >= 52.25);
            if (change === 'loop edit') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 9, endBeat: 12 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => (now < 54 ? 8 + (now - 52) * 2 : 9 + (((now - 54) * 2) % 3));
                await tick(0);
                await advanceUntil(() => hardware.now >= 54.25);
                hardware.now = 54.375;
            } else {
                hardware.followJump = 10;
                await tick(0);
                hardware.followJump = null;
                hardware.nativeCursorBeat = (now) => 10 + (now - 52.25) * 2;
                await tick();
                hardware.now = 52.75;
            }
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes).toHaveLength(3);
            let expectedIntervals = [
                [0, 1],
                [1, 3],
                [3, 3.375],
            ];
            if (change === 'locate') {
                expectedIntervals = [
                    [0, 1],
                    [1, 1.25],
                    [1.25, 1.75],
                ];
            }
            expect(passes.map((take) => [take.passDepthSeconds, take.passSourceEndSeconds])).toEqual(expectedIntervals);
            expect(passes.map((take) => take.startBeat)).toEqual(change === 'loop edit' ? [10, 8, 9] : [10, 8, 10]);
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(3);
            expect(hardware.buffer!.length).toBe((change === 'loop edit' ? 3.375 : 1.75) * 48000);
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );

    it('leaves a same-ID fork unchanged while the outgoing writer crosses a sounded loop wrap', async () => {
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 50;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        flushAutomergeStorageWrites();
        const clipId = activeRecordingRef.current[0]!;
        const takeIds = lane().takes.map((take) => take.id);
        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
        expect(recordedClips().map((clip) => clip.id)).toEqual([clipId]);
        expect(lane().takes.map((take) => take.id)).toEqual(takeIds);
        const successorDocument = JSON.stringify(getCrdtDoc('root'));
        const successorTracks = structuredClone(trackStore.value);
        const successorTakes = structuredClone(takeLaneStore.value);
        const history = structuredClone(undoHistoryStore.value);
        const wraps = playheadWrapCountRef.current;

        await advanceUntil(() => playheadWrapCountRef.current > wraps && playheadPositionRef.current >= 8.25);
        flushAutomergeStorageWrites();

        expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
        expect(trackStore.value).toEqual(successorTracks);
        expect(takeLaneStore.value).toEqual(successorTakes);
        expect(undoHistoryStore.value).toEqual(history);
        await stopPlayback();
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
        expect(trackStore.value).toEqual(successorTracks);
        expect(takeLaneStore.value).toEqual(successorTakes);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each(['manual', 'automatic'] as const)(
        'refuses undated native PCM after root replacement retains the original clip and take IDs (%s)',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 10;
            if (route === 'manual') {
                toggleRecording();
            } else {
                transportStore.set({
                    ...transportStore.value!,
                    punchInEnabled: true,
                    punchInBeat: 10,
                    punchOutBeat: 11.5,
                });
                startPlayheadScheduler();
                await tick(0);
            }
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const takeId = lane().takes[0]!.id;
            let releaseFlush = () => {};
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            hardware.now = 51.25;
            const stopping = stopPlayback();
            await vi.waitFor(() => expect(hardware.flushes).toBe(1));
            flushAutomergeStorageWrites();
            replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
            expect(recordedClips().map((clip) => clip.id)).toEqual([clipId]);
            expect(lane().takes.map((take) => take.id)).toEqual([takeId]);
            const successorDocument = JSON.stringify(getCrdtDoc('root'));
            const successorTracks = structuredClone(trackStore.value);
            const successorTakes = structuredClone(takeLaneStore.value);
            const history = structuredClone(undoHistoryStore.value);
            const audio = await import('#/modules/AudioEngine/useCases');
            const arrangement = await import('#/modules/Arrangement/useCases');
            const cache = vi.spyOn(audio, 'cacheAudioBuffer');
            const recover = vi.spyOn(arrangement, 'prepareRecoveredRecording');
            const commit = vi.spyOn(arrangement, 'commitRecording');
            const discard = vi.spyOn(arrangement, 'discardRecording');
            releaseFlush();
            await stopping;

            expect(hardware.buffer!.length).toBe(12000);
            expect(hardware.buffer!.getChannelData(0)[11999]).toBe(11999);
            expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
            expect(trackStore.value).toEqual(successorTracks);
            expect(takeLaneStore.value).toEqual(successorTakes);
            expect(undoHistoryStore.value).toEqual(history);
            expect(cache).not.toHaveBeenCalled();
            expect(recover).not.toHaveBeenCalled();
            expect(commit).not.toHaveBeenCalled();
            expect(discard).not.toHaveBeenCalled();
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            const { notifyUser } = await import('#/utils/Notification/notifyUser');
            expect(notifyUser).toHaveBeenCalledWith(
                route === 'manual'
                    ? 'Recording stopped — the project switched branches while the take was finishing, so it was not kept.'
                    : 'Punch-in recording stopped — the take was not kept on this branch.',
                'warning'
            );
            expectProjectProjection();
        }
    );

    it('does not resurrect a retired capture owner when its first-frame history becomes readable at terminal', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.hideFirstFrame = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.25);
        // No recording entry exists yet: use the real failed-capture retirement,
        // rather than dispatching an inverse detached from its owning history.
        expect(discardRecording(clipId)).toBe(true);
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        hardware.now = 52.5;
        await stopPlayback();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(hardware.buffer!.length).toBe(72000);
        expect(hardware.buffer!.getChannelData(0)[71999]).toBe(71999);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expectProjectProjection();
    });

    it.each(['manual', 'punch'] as const)(
        '%s retains its ending when native dating arrives before a first-frame publication held through terminal',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            if (route === 'manual') {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            hardware.nativeTimingUnavailable = false;
            if (route === 'punch') {
                await advanceUntil(() => hardware.now >= 51.9);
                expect(hardware.flushes).toBe(0);
                expect(transportStore.value?.isRecording).toBe(true);
            } else {
                await advanceUntil(() => hardware.now >= 51.75);
                hardware.now = 51.9;
            }
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const startBeat = route === 'manual' ? 10 : 10.125;
            const endBeat = route === 'manual' ? 11.8 : 11.5;
            expect(clip).toMatchObject({ id: clipId, muted: false });
            expect(clip.startBeat).toBeCloseTo(startBeat, 10);
            expect(clip.endBeat).toBeCloseTo(endBeat, 10);
            expect(lane().takes.map((take) => take.id)).toEqual([originalTakeId]);
            expect(hardware.buffer!.duration).toBeGreaterThan((endBeat - startBeat) / 2);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(startBeat, 12, startBeat, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            expect(hardware.sourceStarts).toHaveLength(1);
            expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo((endBeat - startBeat) / 2, 10);
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await undo();
            expect(recordedClips()).toHaveLength(0);
            await redo();
            expect(recordedClips()[0]).toEqual(clip);
            expect(lane().takes.map((take) => take.id)).toEqual([originalTakeId]);
            expectProjectProjection();
        }
    );

    it.each([
        { route: 'manual', peerSelected: false },
        { route: 'punch', peerSelected: true },
    ] as const)('$route keeps undated PCM as one muted recoverable gesture', async ({ route, peerSelected }) => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeTimingUnavailable = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        if (route === 'punch') {
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        }
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        if (route === 'manual') {
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        }
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const clipId = activeRecordingRef.current[0]!;
        const takeId = lane().takes[0]!.id;
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId,
            name: 'speculative',
            startBeat: 8,
            endBeat: 12,
            sourceOffsetBeats: 0,
        });
        const speculativeId = lane().takes.find((take) => take.name === 'speculative')!.id;
        const peer = {
            id: 'peer-take',
            clipId: 'base-clip',
            name: 'Peer comp',
            startBeat: 8,
            endBeat: 12,
            selected: peerSelected,
        };
        const peerRegion = { startBeat: 8, endBeat: 9, takeId: peer.id };
        takeLaneStore.set({
            lanes: takeLaneStore.value!.lanes.map((row) => ({
                ...row,
                takes: [
                    ...row.takes.map((take) => {
                        if (take.id === speculativeId) {
                            return { ...take, selected: true };
                        }
                        if (take.id === takeId) {
                            return { ...take, name: 'Original take renamed' };
                        }
                        return take;
                    }),
                    peer,
                ],
                activeCompRegions: [peerRegion, { startBeat: 10, endBeat: 11, takeId: speculativeId }],
            })),
        });
        hardware.now = 51.25;
        await stopPlayback();
        const recovery = recordedClips()[0]!;
        expect(recovery).toMatchObject({
            id: clipId,
            startBeat: 0,
            endBeat: 1,
            muted: true,
            audioOffsetBeats: 0,
            loopEnabled: false,
        });
        expect(recovery.name).toContain('align before playback');
        expect(lane().takes).toHaveLength(2);
        expect(lane().takes.find((take) => take.id === takeId)).toEqual({
            id: takeId,
            clipId,
            name: 'Original take renamed',
            startBeat: 0,
            endBeat: 1,
            selected: !peerSelected,
        });
        expect(lane().takes.find((take) => take.id === peer.id)).toEqual(peer);
        expect(lane().activeCompRegions).toEqual([peerRegion]);
        const length = Math.round((51.25 - hardware.zeroFrame / hardware.sampleRate) * hardware.sampleRate);
        expect(hardware.buffer!.length).toBe(length);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.getChannelData(0)[length - 1]).toBe(length - 1);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toHaveLength(0);
        expect(lane().takes).toEqual([peer]);
        await redo();
        expect(recordedClips()[0]).toEqual(recovery);
        expect(lane().takes.find((take) => take.id === takeId)?.clipId).toBe(clipId);
        expect(lane().activeCompRegions).toEqual([peerRegion]);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual', carrier: 'ahead', browserBeat: 9.8 },
        { route: 'manual', carrier: 'behind', browserBeat: 10.2 },
        { route: 'punch', carrier: 'ahead', browserBeat: 9.8 },
        { route: 'punch', carrier: 'behind', browserBeat: 10.2 },
        { route: 'manual', carrier: 'cached by 50ms', browserBeat: 10, lag: 0.05 },
        { route: 'punch', carrier: 'cached by 50ms', browserBeat: 10, lag: 0.05 },
        { route: 'manual', carrier: 'cached by 5ms', browserBeat: 10, lag: 0.005 },
        { route: 'punch', carrier: 'cached by 150ms', browserBeat: 10, lag: 0.15 },
        { route: 'manual', carrier: 'compensated output', browserBeat: 10, compensated: true },
    ])(
        'keeps one $route audible native pass boundary when the carrier is $carrier of the browser',
        async ({ route, browserBeat, lag = 0, compensated = false }) => {
            hardware.captureLag = lag;
            hardware.latencySeconds = compensated ? 0.02 : 0;
            hardware.outputLatency = compensated ? 0.03 : 0;
            hardware.trackLatency = compensated ? 0.01 : 0;
            hardware.outputContextOffset = compensated ? -0.05 : 0;
            hardware.nativeSampleOffset = compensated ? -0.1 : 0;
            hardware.now = compensated ? 51.05 : 51;
            const nativeStart = hardware.now;
            hardware.nativeCursorBeat = (now) => {
                const sample = now < 51.5 ? now : Math.max(hardware.previousNativeSampleSeconds, now - lag);
                return 8 + ((2 + (sample - nativeStart) * 2) % 4);
            };
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: browserBeat });
            playheadPositionRef.current = browserBeat;
            playheadClockRef.beat = browserBeat;
            playheadClockRef.audioTimeSeconds = 51;

            if (route === 'manual') {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            // Independent output-presentation fixture: Cseam=51.9, raw F0=51.05,
            // and L=.02+.03+.01. The second pass must enter PCM at .91s/43680.
            const expectedBoundary = compensated ? 0.91 : 52 - hardware.zeroFrame / hardware.sampleRate;
            const incomingDuration = compensated ? 0.29 : 0.25;
            const incomingEndBeat = compensated ? 8.58 : 8.5;
            const expectedFirstFrame = Math.round(expectedBoundary * hardware.sampleRate);
            await advanceUntil(() => hardware.now >= 52.1875);
            hardware.now = 52.25;
            await stopPlayback();

            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
            const second = placed.find((take) => take.id !== first.id)!;
            expect(first.passDepthSeconds).toBeCloseTo(0, 10);
            let expectedStartBeat = route === 'manual' ? 10 : 10.125;
            let expectedZeroFrame = route === 'manual' ? 2448000 : 2451000;
            if (compensated) {
                expectedStartBeat = 10.18;
                expectedZeroFrame = 2450400;
            }
            expect(first.startBeat).toBeCloseTo(expectedStartBeat, 10);
            expect(first.endBeat).toBeCloseTo(12, 10);
            expect(first.passSourceEndSeconds).toBeCloseTo(expectedBoundary, 10);
            expect(second.passDepthSeconds).toBeCloseTo(expectedBoundary, 10);
            expect(second.passSourceEndSeconds).toBeCloseTo(expectedBoundary + incomingDuration, 10);
            expect(second.startBeat).toBe(8);
            expect(second.endBeat).toBeCloseTo(incomingEndBeat, 10);
            expect(hardware.zeroFrame).toBe(expectedZeroFrame);
            const incomingFrames = compensated ? 13920 : 12000;
            expect(hardware.buffer?.length).toBe(expectedFirstFrame + incomingFrames);
            await executeAppAction({
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 8, endBeat: incomingEndBeat },
            });
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (clip) => clip.regionStartBeat === 8
            )!;
            expect(selected).toBeDefined();
            expect((selected.audioOffsetBeats ?? 0) / 2).toBeCloseTo(expectedBoundary, 10);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(8, incomingEndBeat, 8, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            const source = hardware.sourceStarts.find(
                (entry) => Math.abs(entry.sourceSeconds - expectedBoundary) < 1e-9
            )!;
            expect(source).toBeDefined();
            expect(source.durationSeconds).toBeCloseTo(incomingDuration, 10);
            const firstFrame = Math.round(source.sourceSeconds * hardware.sampleRate);
            const endFrame = Math.round((source.sourceSeconds + source.durationSeconds) * hardware.sampleRate);
            expect(firstFrame).toBe(expectedFirstFrame);
            expect(endFrame).toBe(expectedFirstFrame + incomingFrames);
            expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(expectedFirstFrame);
            expect(hardware.buffer!.getChannelData(0)[endFrame - 1]).toBe(expectedFirstFrame + incomingFrames - 1);
            expect(endFrame).toBe(hardware.buffer!.length);
            // Public bounce route runs the real offline comp resolver and playback
            // projector. The context records the source commands, not rendered DSP.
            const offlineStarts: { sourceSeconds: number; durationSeconds: number; buffer: AudioBuffer | null }[] = [];
            const node = () => ({
                connect: () => {},
                disconnect: () => {},
                gain: {
                    value: 1,
                    setValueAtTime: () => {},
                    linearRampToValueAtTime: () => {},
                    cancelScheduledValues: () => {},
                },
                pan: { value: 0 },
            });
            vi.stubGlobal(
                'OfflineAudioContext',
                class {
                    sampleRate = hardware.sampleRate;
                    currentTime = 0;
                    destination = node();
                    createGain = node;
                    createStereoPanner = node;
                    createBufferSource() {
                        return {
                            ...node(),
                            buffer: null as AudioBuffer | null,
                            playbackRate: { value: 1 },
                            start(_when: number, sourceSeconds: number, durationSeconds: number) {
                                offlineStarts.push({ sourceSeconds, durationSeconds, buffer: this.buffer });
                            },
                            stop: () => {},
                        };
                    }
                    startRendering = () => Promise.resolve(hardware.buffer!);
                }
            );
            configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
            registeredParameterChase.fill(() => []);
            configureOfflineMidiEventProjection({
                createProjector: () => () => [],
                selectProbability: () => true,
                createChordPitchProjector:
                    () =>
                    ({ pitch }) =>
                        pitch,
                evaluateAutomationValue: () => null,
            });
            await renderTrackSubgraphOffline({
                targetTrackId: TRACK_ID,
                renderTracks: trackStore.value!.tracks,
                startBeat: 0,
                endBeat: incomingEndBeat,
                includeAutomation: false,
            });
            expect(offlineStarts).toHaveLength(1);
            expect(offlineStarts[0]!.sourceSeconds).toBeCloseTo(source.sourceSeconds, 10);
            expect(
                offlineStarts[0]!.durationSeconds,
                JSON.stringify({
                    first,
                    second,
                    clip: recordedClips()[0],
                    source,
                    offline: offlineStarts[0],
                    firstFrame,
                    endFrame,
                    pcmFrames: hardware.buffer!.length,
                })
            ).toBeCloseTo(source.durationSeconds, 10);
            expect(offlineStarts[0]!.buffer!.getChannelData(0)[firstFrame]).toBe(expectedFirstFrame);
            expect(offlineStarts[0]!.buffer!.getChannelData(0)[endFrame - 1]).toBe(
                expectedFirstFrame + incomingFrames - 1
            );
            expectProjectProjection();
        }
    );

    it('stages a late native wrap once when the browser has not reached its seam horizon', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativeCursorBeat = (now) => 8 + ((3.7 + (now - 51) * 2) % 4);
        setGestureClockSource({
            getAudioTimeSeconds: () => hardware.now,
            readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
        });
        // The browser integration trails the native cursor by 0.4 beats, so
        // 0.2 s later the native engine has wrapped (8.1) while the browser
        // stands at 11.7 with its look-ahead horizon short of the seam.
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.3 });
        playheadPositionRef.current = 11.3;
        playheadClockRef.beat = 11.3;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.2);
        expect(playheadClockRef.beat).toBeCloseTo(11.7, 10);
        expect(schedulerSession.pendingSeam).toBeNull();
        await tick(0.01);
        hardware.now = 51.25;
        await stopPlayback();
        const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(placed).toHaveLength(2);
        const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
        expect(first.startBeat).toBeCloseTo(11.7, 10);
        expect(first.endBeat).toBeCloseTo(12, 10);
        const second = placed.find((take) => take.startBeat === 8)!;
        expect(second.passDepthSeconds).toBeCloseTo(0.15, 10);
        expect(second.passSourceEndSeconds).toBeCloseTo(0.25, 10);
        expect(second.endBeat).toBeCloseTo(8.2, 10);
        expect(hardware.buffer!.getChannelData(0)[7200]).toBe(7200);
        expect(hardware.buffer!.length).toBe(12000);
        expectProjectProjection();
    });

    it('keeps the closing owner’s dated passes when timing disappears and a successor rolls during flush', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.125);
        let releaseFlush = () => {};
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });
        hardware.nativeTimingUnavailable = true;
        hardware.now = 52.25;
        const closing = stopPlayback();
        await vi.waitFor(() => expect(hardware.flushes).toBe(1));
        expect(recordingLifecycle.isClosingRecording()).toBe(true);
        hardware.nativeCursorBeat = () => 9.5;
        await startPlayback();
        const successorGeneration = schedulerSession.generation;
        hardware.now = 52.75;
        releaseFlush();
        await closing;
        expect(schedulerSession.generation).toBe(successorGeneration);
        expect(transportStore.value?.isPlaying).toBe(true);
        const passes = lane()
            .takes.filter((take) => take.passDepthSeconds !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        expect(passes[0]).toMatchObject({ passDepthSeconds: 0, passSourceEndSeconds: 1 });
        expect(passes[1]).toMatchObject({ passDepthSeconds: 1, passSourceEndSeconds: 1.25 });
        expect(hardware.buffer!.length).toBe(60000);
        expect(hardware.buffer!.getChannelData(0)[59999]).toBe(59999);
        const { notifyUser } = await import('#/utils/Notification/notifyUser');
        expect(
            vi.mocked(notifyUser).mock.calls.filter(([message]) => message.includes('timing could not be verified'))
        ).toHaveLength(1);
        expectProjectProjection();
    });

    it.each([51.99, 52.02])(
        'retains first PCM at %s on the native terminal seam epoch before the next tick',
        async (firstFrame) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            hardware.deferFirstFrame = true;
            hardware.tornFirstFrame = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadPositionRef.current = 9.8;
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.9375);
            expect(playheadClockRef.beat).toBeCloseTo(11.675, 10);
            hardware.zeroFrame = Math.round(firstFrame * hardware.sampleRate);
            hardware.now = 52.05;
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const mediaBeat = clip.startBeat - (clip.audioOffsetBeats ?? 0);
            expect(mediaBeat).toBeCloseTo(firstFrame < 52 ? 11.98 : 8.04, 10);
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(firstFrame < 52 ? 2 : 1);
            const incoming = placed.find((take) => take.startBeat < 9)!;
            expect(incoming.startBeat).toBeCloseTo(firstFrame < 52 ? 8 : 8.04, 10);
            expect(incoming.endBeat).toBeCloseTo(8.1, 10);
            expect(incoming.passDepthSeconds).toBeCloseTo(Math.max(0, 52 - firstFrame), 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(52.05 - firstFrame, 10);
            const sourceFrame = Math.round(incoming.passDepthSeconds! * hardware.sampleRate);
            expect(hardware.buffer!.getChannelData(0)[sourceFrame]).toBe(sourceFrame);
            expect(hardware.buffer!.length).toBe(Math.round((52.05 - firstFrame) * hardware.sampleRate));
            expectProjectProjection();
        }
    );

    it.each(['native', 'browser'] as const)(
        'hands a planned audio boundary to %s without duplicating its take',
        async (destination) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            const carrier = (now: number) => 8 + ((3.8 + (now - 51) * 2) % 4);
            hardware.nativeCursorBeat = destination === 'browser' ? carrier : null;
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
            playheadPositionRef.current = 11.8;
            playheadClockRef.beat = 11.8;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await tick(0.01);
            const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            hardware.nativeCursorBeat = destination === 'native' ? carrier : null;
            await tick(0.015);
            await tick(0.075);
            await tick(0.025);
            hardware.now = 51.25;
            await stopPlayback();
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            expect(placed.find((take) => take.sourceOffsetBeats === 0)?.id).toBe(plannedId);
            expect(placed.find((take) => take.id === plannedId)?.passSourceEndSeconds).toBeCloseTo(0.1, 10);
            const incoming = placed.find((take) => take.id !== plannedId)!;
            expect(incoming.passDepthSeconds).toBeCloseTo(0.1, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(0.25, 10);
            expect(hardware.buffer!.length).toBe(12000);
            expect(hardware.buffer!.getChannelData(0)[4800]).toBe(4800);
            expectProjectProjection();
        }
    );

    it.each(['loop edit', 'follow jump'] as const)(
        'replaces an unsounded native boundary on a %s and retains its captured entry',
        async (change) => {
            hardware.latencySeconds = 0;
            hardware.now = 51;
            hardware.nativeCursorBeat = (now) => 8 + ((3.8 + (now - 51) * 2) % 4);
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.6 });
            playheadPositionRef.current = 11.6;
            playheadClockRef.beat = 11.6;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            if (change === 'loop edit') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 11.9 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => 8 + ((3.8 + (now - 51) * 2) % 3.9);
            } else {
                hardware.followJump = 9;
            }
            await tick(0.025);
            if (change === 'follow jump') {
                hardware.followJump = null;
                hardware.nativeCursorBeat = (now) => 9 + (now - 51.025) * 2;
            }
            await tick(0.05);
            hardware.now = 51.15;
            await stopPlayback();
            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            const first = placed.find((take) => take.id === plannedId)!;
            const boundarySeconds = change === 'loop edit' ? 0.05 : 0.025;
            expect(first.passDepthSeconds).toBeCloseTo(0, 10);
            expect(first.passSourceEndSeconds).toBeCloseTo(boundarySeconds, 10);
            expect(first.startBeat).toBeCloseTo(11.8, 10);
            expect(first.endBeat).toBeCloseTo(11.8 + boundarySeconds * 2, 10);
            const incoming = placed.find((take) => take.id !== plannedId)!;
            expect(incoming.startBeat).toBe(change === 'loop edit' ? 8 : 9);
            expect(incoming.passDepthSeconds).toBeCloseTo(boundarySeconds, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(0.15, 10);
            expect(hardware.buffer!.getChannelData(0)[Math.round(boundarySeconds * hardware.sampleRate)]).toBe(
                Math.round(boundarySeconds * hardware.sampleRate)
            );
            expectProjectProjection();
        }
    );

    it('keeps pending native admission on a sounded first-frame epoch before its clip opens', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        let admit!: () => void;
        hardware.admissionGate = new Promise<void>((resolve) => {
            admit = resolve;
        });
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        setGestureClockSource({
            getAudioTimeSeconds: () => hardware.now,
            readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
        });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadPositionRef.current = 9.8;
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(hardware.starts).toBe(1));
        expect(activeRecordingRef.current).toEqual([]);
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.0625);
        hardware.zeroFrame = Math.round(52.02 * hardware.sampleRate);
        admit();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        hardware.now = 52.15;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(8.04, 10);
        // An ordinary, unstaged clip retains the existing one-beat editable
        // handle. Playback still ends at its finite captured PCM availability.
        expect(clip.endBeat).toBeCloseTo(9.04, 10);
        expect(hardware.buffer!.length).toBe(6240);
        expect(hardware.buffer!.getChannelData(0)[6239]).toBe(6239);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.13, 10);
        expectProjectProjection();
    });

    it('joins native playback on its audible clock without moving the producer first frame', async () => {
        hardware.now = 51;
        hardware.nativeCursorBeat = () => 10;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadPositionRef.current = 9.8;
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        const producerStartsAtNativeRead: number[] = [];
        const nativeCursor = vi.fn(() => {
            producerStartsAtNativeRead.push(hardware.starts);
            return 10;
        });
        const audioTime = vi.fn(() => hardware.now);
        setGestureClockSource({ getAudioTimeSeconds: audioTime, readNativeCursorBeats: nativeCursor });

        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        expect(hardware.starts).toBe(1);
        expect(hardware.zeroFrame).toBe(2448000);
        expect(hardware.correlation).toEqual({ beat: 9.8, contextSeconds: 51 });
        expect(producerStartsAtNativeRead).toEqual([]);
        expect(nativeCursor).not.toHaveBeenCalled();
        expect(audioTime).not.toHaveBeenCalled();

        hardware.now = 51.5;
        await stopPlayback();

        const [clip] = recordedClips();
        expect(clip?.startBeat).toBeCloseTo(9.8, 10);
        expect(clip?.endBeat).toBeCloseTo(10.8, 10);
        expect(clip?.audioOffsetBeats ?? 0).toBe(0);
        expect(hardware.zeroFrame).toBe(2448000);
        expect(hardware.buffer?.duration).toBe(0.5);
        expect(hardware.buffer?.length).toBe(24000);
        expect(hardware.buffer?.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer?.getChannelData(0)[23999]).toBe(23999);
        expect(audioBufferCache.get(clip!.audioBufferId!)).toBe(hardware.buffer);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });

    it('closes an initially unreachable punch at its original out on the first qualifying loop occurrence', async () => {
        hardware.latencySeconds = 0;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const initial = schedulerSession.automaticPunch?.read();
        if (initial?.status !== 'open') {
            throw new Error('Valid capture did not admit an open start');
        }
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        expect(hardware.flushes).toBe(0);
        expect(schedulerSession.automaticPunch?.read()).toMatchObject({
            status: 'open',
            startContextSeconds: initial.startContextSeconds,
        });
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } }, { skipUndo: true });
        await tick();
        const bound = schedulerSession.automaticPunch?.read();
        if (bound?.status !== 'bounded') {
            throw new Error('The expanded loop did not admit the original punch out');
        }
        expect(bound.startContextSeconds).toBe(initial.startContextSeconds);
        expect(bound.ending.midiPosition.beat).toBe(14);
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 15 } }, { skipUndo: true });
        await advanceUntil(() => hardware.buffer !== null);
        await recordingLifecycle.waitForCommits();
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBe(14);
        expect(lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length).toBeGreaterThanOrEqual(2);
        const lastRequiredFrame =
            Math.round(bound.ending.contextSeconds * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastRequiredFrame]).toBe(lastRequiredFrame);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        await redo();
        expect(recordedClips()).toEqual([clip]);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual', boundary: 'ordinary' },
        { route: 'punch', boundary: 'ordinary' },
        { route: 'punch', boundary: 'seam' },
        { route: 'punch', boundary: 'late wrap' },
    ] as const)(
        '$route manual terminal places its second pass after $boundary marker edit',
        async ({ route, boundary }) => {
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                expect(transportStore.value).toMatchObject({
                    punchInEnabled: true,
                    punchInBeat: 10,
                    punchOutBeat: 14,
                    loopStart: 8,
                    loopEnd: 12,
                });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                startPlayheadScheduler();
                await advanceUntil(() => hardware.starts === 1);
            } else {
                hardware.now = 51;
                transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
                playheadPositionRef.current = 10;
                playheadClockRef.beat = 10;
                playheadClockRef.audioTimeSeconds = 51;
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
                startPlayheadScheduler();
            }
            expect(hardware.zeroFrame / hardware.sampleRate).toBe(51);
            expect(hardware.correlation).toEqual({ beat: 10, contextSeconds: 51 });
            // Counter is emitted by the real scheduler; two completed pass takes prove staging routes ran.
            await advanceUntil(
                () =>
                    playheadWrapCountRef.current >= 2 &&
                    lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 2
            );
            const second = lane().takes.find((take) => take.sourceOffsetBeats === 2);
            expect(second).toBeDefined();
            expect(
                lane()
                    .takes.filter((take) => take.sourceOffsetBeats !== undefined)
                    .map((take) => take.sourceOffsetBeats)
            ).toEqual([0, 2]);
            expect(second).not.toHaveProperty('passStartBeats');
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            const punchOut = { ordinary: 11, seam: 11.9, 'late wrap': 11.79 }[boundary];
            await executeAppAction({ type: 'setPunchOut', payload: { beat: punchOut } }, { skipUndo: true });
            expect(transportStore.value?.punchOutBeat).toBe(punchOut);
            if (route === 'punch') {
                if (boundary === 'late wrap') {
                    // Move the loop end onto a rolling playhead below the seam
                    // band. The next ordinary tick takes the real late-wrap arm.
                    await advanceUntil(() => playheadPositionRef.current >= 11.75);
                    expect(schedulerSession.pendingSeam).toBeNull();
                    await executeAppAction(
                        { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 11.8 } },
                        { skipUndo: true }
                    );
                    await tick();
                    expect(playheadWrapCountRef.current).toBeGreaterThan(2);
                }
                if (boundary === 'ordinary') {
                    await advanceUntil(() => playheadPositionRef.current >= punchOut);
                } else if (boundary === 'seam') {
                    await advanceUntil(() => playheadPositionRef.current >= 11.875);
                    hardware.now += 0.025;
                }
                expect(hardware.buffer).toBeNull();
                expect(transportStore.value?.isRecording).toBe(true);
                if (boundary === 'seam') {
                    expect(schedulerSession.pendingSeam).not.toBeNull();
                }
                await stopActiveRecording();
                await recordingLifecycle.waitForCommits();
            } else {
                await advanceUntil(() => playheadPositionRef.current >= 11);
                await stopActiveRecording();
            }
            flushAutomergeStorageWrites();
            const clips = trackStore.value!.tracks.find((track) => track.id === TRACK_ID)!.clips;
            const raw = getCrdtDoc<Project>('root')!;
            expect(raw.tracks.tracks.find((track) => track.id === TRACK_ID)!.clips).toEqual(clips);
            expect(raw.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.past[0]).toMatchObject({
                kind: 'action',
                action: { type: 'commitRecording' },
            });
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const resolved = resolveClipsWithComping(TRACK_ID, clips);
            const fragment = resolved.find((clip) => clip.regionEndBeat === 12)!;
            const originSeconds =
                5 +
                (hardware.zeroFrame / hardware.sampleRate - hardware.correlation!.contextSeconds) -
                hardware.latencySeconds;
            const expectedSourceSeconds = 6 - 5 + 5 - originSeconds;
            const actualSourceSeconds = ((fragment.audioOffsetBeats ?? 0) * 60) / 120;
            expect(originSeconds).toBeCloseTo(4.9, 10);
            expect(clips).toHaveLength(1);
            expect(clips[0]?.startBeat).toBe(8);
            expect(clips[0]?.audioOffsetBeats).toBeCloseTo(-1.8, 10);
            expect(activeRecordingRef.current).toEqual([]);
            expect(clips[0]?.endBeat).toBe(12);
            expect(fragment.regionStartBeat).toBe(8);
            expect(actualSourceSeconds).toBeCloseTo(expectedSourceSeconds, 10);
            const frame = Math.round(actualSourceSeconds * hardware.sampleRate);
            expect(frame).toBe(52800);
            const media = fragment.audioBufferId && audioBufferCache.get(fragment.audioBufferId);
            expect(media).toBe(hardware.buffer);
            if (!media) {
                throw new Error('Resolved pass has no captured media');
            }
            expect(media.getChannelData(0)[frame]).toBe(52800);
            const placedPass = lane().takes.find((take) => take.id === second!.id)!;
            expect(placedPass.passAnchorSeconds).toBeCloseTo(-0.9, 10);
            expect(placedPass.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(getCrdtDoc<Project>('root')!.takeLanes.lanes).toEqual(takeLaneStore.value!.lanes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();

            // Comp selection is deliberately outside history. One undo still owns
            // the complete recording, and redo retains its clip and pass placement.
            const committedClip = structuredClone(clips[0]);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            expectProjectProjection();
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(0);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (clip) => clip.regionEndBeat === 12
            )!;
            expect(replayed.regionStartBeat).toBe(8);
            expect(replayed.audioOffsetBeats).toBeCloseTo(2.2, 10);
            expect(replayed.audioBufferId).toBe(fragment.audioBufferId);
            expectProjectProjection();
        }
    );

    it.each([8, 10])(
        'keeps the rolling run-up on its physical clock through tempo and loop-entry %s edits',
        async (entryBeat) => {
            hardware.now = 51;
            transportStore.set({
                ...transportStore.value!,
                isPlaying: true,
                tempo: 120,
                playheadPosition: 6,
            });
            playheadPositionRef.current = 6;
            playheadClockRef.beat = 6;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            expect(hardware.zeroFrame / hardware.sampleRate).toBe(51);

            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            expect(transportStore.value?.tempo).toBe(60);
            if (entryBeat === 10) {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 10, endBeat: 12 } },
                    { skipUndo: true }
                );
            }
            const depth = entryBeat - 6 + 0.1;
            startPlayheadScheduler();
            await advanceUntil(
                () =>
                    playheadWrapCountRef.current >= 1 &&
                    lane().takes.some((take) => take.sourceOffsetBeats === entryBeat - 6)
            );
            const first = lane().takes.find((take) => take.sourceOffsetBeats === entryBeat - 6);
            expect(first).toBeDefined();
            await stopActiveRecording();
            flushAutomergeStorageWrites();

            const placed = lane().takes.find((take) => take.id === first!.id);
            expect(placed!.passDepthSeconds).toBeCloseTo(depth, 10);
            const rawTake = getCrdtDoc<Project>('root')!.takeLanes.lanes[0]?.takes.find(
                (take) => take.id === first!.id
            );
            expect(rawTake!.passDepthSeconds).toBeCloseTo(depth, 10);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: first!.id, startBeat: entryBeat, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => Math.abs(fragment.regionStartBeat - entryBeat) < 1e-9
            );
            expect(selected).toBeDefined();
            const sourceSeconds = ((selected!.audioOffsetBeats ?? 0) * 60) / 60;
            const expectedFrame = Math.round(depth * hardware.sampleRate);
            expect(expectedFrame).toBe(Math.round(depth * hardware.sampleRate));
            expect(hardware.buffer!.getChannelData(0)[expectedFrame]).toBe(Math.round(depth * hardware.sampleRate));
            expect(sourceSeconds).toBeCloseTo(depth, 10);
            const media = selected!.audioBufferId && audioBufferCache.get(selected!.audioBufferId);
            expect(media).toBe(hardware.buffer);
            expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
                Math.round(depth * hardware.sampleRate)
            );
            const committedClip = structuredClone(recordedClips()[0]);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: first!.id, startBeat: entryBeat, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => Math.abs(fragment.regionStartBeat - entryBeat) < 1e-9
            )!;
            expect(((replayed.audioOffsetBeats ?? 0) * 60) / 60).toBeCloseTo(depth, 10);
            expect(replayed.audioBufferId).toBe(selected!.audioBufferId);
        }
    );

    it.each([10, 7])('moves the first pass clock with loop entry %s after the old entry sounded', async (entryBeat) => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadPositionRef.current >= 8.2);
        expect(playheadPositionRef.current).toBeLessThan(10);
        await executeAppAction(
            { type: 'setLoopRegion', payload: { startBeat: entryBeat, endBeat: 12 } },
            { skipUndo: true }
        );
        await tick();
        const editClock = hardware.now;
        await advanceUntil(() => lane().takes.some((take) => take.sourceOffsetBeats === entryBeat - 6));
        const first = lane().takes.find((take) => take.sourceOffsetBeats === entryBeat - 6)!;
        await stopActiveRecording();
        const depth = entryBeat === 10 ? 2.1 : editClock - 51 + 0.1;
        const placed = lane().takes.find((take) => take.id === first.id)!;
        expect(placed.startBeat).toBe(entryBeat);
        expect(placed.passDepthSeconds).toBeCloseTo(depth, 10);
        expectProjectProjection();
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: entryBeat, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === entryBeat
        )!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(depth, 10);
        const media = selected.audioBufferId && audioBufferCache.get(selected.audioBufferId);
        expect(media).toBe(hardware.buffer);
        expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(depth * hardware.sampleRate)
        );
        const takes = structuredClone(lane().takes);
        const clips = structuredClone(recordedClips());
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });

    it('preserves the completed first pass clock when a later loop entry moves', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadPositionRef.current >= 8.2);
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 2)!;
        expect(first).toBeDefined();
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 10, endBeat: 12 } }, { skipUndo: true });
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        await stopActiveRecording();
        const placed = lane().takes.find((take) => take.id === first.id)!;
        expect(placed.startBeat).toBe(8);
        expect(placed.passDepthSeconds).toBeCloseTo(1.1, 10);
        const editedPass = lane().takes.find((take) => take.startBeat === 10 && take.id !== first.id)!;
        expect(editedPass.passDepthSeconds).toBeCloseTo(4.1, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const committedClips = structuredClone(recordedClips());
        const committedTakes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(committedClips);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 8, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((clip) => clip.regionStartBeat === 8)!;
        expect((selected.audioOffsetBeats ?? 0) / 2).toBeCloseTo(1.1, 10);
        expect(hardware.buffer!.getChannelData(0)[52800]).toBe(52800);
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: editedPass.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        const selectedEdited = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 10
        )!;
        const sourceSeconds = (selectedEdited.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(4.1, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(196800);
    });

    it('keeps the first short-loop pass on its physical run-up entry and late wrap', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 7.9, loopEnd: 8.1 });
        playheadPositionRef.current = 7.9;
        playheadClockRef.beat = 7.9;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.01);
        expect(hardware.now).toBeLessThan(51.05);
        expect(schedulerSession.pendingSeam).toBeNull();
        await advanceUntil(() => playheadWrapCountRef.current >= 2);
        const first = lane().takes.find((take) => take.sourceOffsetBeats !== undefined);
        expect(first).toBeDefined();
        await stopActiveRecording();
        const committed = lane().takes.find((take) => take.id === first!.id)!;
        expect(committed.passDepthSeconds).toBeCloseTo(0.15, 10);
        expectProjectProjection();
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: committed.id, startBeat: 8, endBeat: 8.1 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => Math.abs(clip.regionStartBeat - 8) < 1e-9
        )!;
        const sourceSeconds = (selected.audioOffsetBeats ?? 0) / 2;
        expect(sourceSeconds).toBeCloseTo(0.15, 10);
        expect(hardware.buffer!.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(7200);
    });

    it('stages a take for every pass a main-thread stall played through', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
        playheadPositionRef.current = 8;
        playheadClockRef.beat = 8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam).toBeNull();
        // Loop [8, 12) at 120 BPM is a two-second pass. No tick runs from
        // 51.0625 s to 56 s while the audio and the recorder keep going: the
        // seams at 53 s and 55 s both sound, and the roll stands 1 s into the
        // third pass.
        await tick(56 - hardware.now);
        expect(playheadWrapCountRef.current).toBe(2);
        expect(playheadClockRef.beat).toBeCloseTo(10, 10);
        const staged = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        expect(staged.map((take) => take.sourceOffsetBeats)).toEqual([0, 4]);
        await stopActiveRecording();
        // The capture's first sample is at 51 s less the 0.1 s input latency;
        // each pass's source window runs from its own entry to its own seam.
        const passTakes = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        const passWindows = passTakes.map(({ sourceOffsetBeats, passDepthSeconds, passSourceEndSeconds }) => ({
            sourceOffsetBeats,
            passDepthSeconds,
            passSourceEndSeconds,
        }));
        const placed = passWindows.sort(
            (left, right) => (left.sourceOffsetBeats ?? 0) - (right.sourceOffsetBeats ?? 0)
        );
        expect(placed).toEqual([
            {
                sourceOffsetBeats: 0,
                passDepthSeconds: expect.closeTo(0.1, 10),
                passSourceEndSeconds: expect.closeTo(2.1, 10),
            },
            {
                sourceOffsetBeats: 4,
                passDepthSeconds: expect.closeTo(2.1, 10),
                passSourceEndSeconds: expect.closeTo(4.1, 10),
            },
            {
                sourceOffsetBeats: 8,
                passDepthSeconds: expect.closeTo(4.1, 10),
                passSourceEndSeconds: expect.closeTo(5, 10),
            },
        ]);
        expectProjectProjection();
    });

    it('counts the planned seam a stall supersedes and stages each pass after it once', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
        playheadPositionRef.current = 8;
        playheadClockRef.beat = 8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const plannedSeam = schedulerSession.pendingSeam!.seamAudioTime;
        expect(plannedSeam).toBeCloseTo(53, 10);
        expect(playheadWrapCountRef.current).toBe(0);
        // The tick right after the seam detection stalls: no tick runs until
        // 56 s, so the planned seam at 53 s and the next at 55 s both sound and
        // the roll stands 1 s into the third pass.
        await tick(56 - hardware.now);
        expect(playheadWrapCountRef.current).toBe(2);
        expect(playheadClockRef.beat).toBeCloseTo(10, 10);
        const staged = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        expect(staged.map((take) => take.sourceOffsetBeats)).toEqual([0, 4]);
        await stopActiveRecording();
        const passTakes = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined);
        const passWindows = passTakes.map(({ sourceOffsetBeats, passDepthSeconds, passSourceEndSeconds }) => ({
            sourceOffsetBeats,
            passDepthSeconds,
            passSourceEndSeconds,
        }));
        const placed = passWindows.sort(
            (left, right) => (left.sourceOffsetBeats ?? 0) - (right.sourceOffsetBeats ?? 0)
        );
        expect(placed).toEqual([
            {
                sourceOffsetBeats: 0,
                passDepthSeconds: expect.closeTo(0.1, 10),
                passSourceEndSeconds: expect.closeTo(2.1, 10),
            },
            {
                sourceOffsetBeats: 4,
                passDepthSeconds: expect.closeTo(2.1, 10),
                passSourceEndSeconds: expect.closeTo(4.1, 10),
            },
            {
                sourceOffsetBeats: 8,
                passDepthSeconds: expect.closeTo(4.1, 10),
                passSourceEndSeconds: expect.closeTo(5, 10),
            },
        ]);
        expectProjectProjection();
    });

    it('dates the first physical entry when a loop edit moves its start behind the run-up', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 6 });
        playheadPositionRef.current = 6;
        playheadClockRef.beat = 6;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick(0.1);
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 5, endBeat: 12 } }, { skipUndo: true });
        await tick(0.01);
        const entryClock = hardware.now;
        await advanceUntil(() => lane().takes.some((take) => take.sourceOffsetBeats === 0));
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        await stopActiveRecording();
        expect(lane().takes.find((take) => take.id === first.id)!.passDepthSeconds).toBeCloseTo(
            entryClock - 51 + hardware.latencySeconds,
            10
        );
        expectProjectProjection();
    });

    it('replaces a cancelled planned seam with the edit clock and keeps the next pass PCM in order', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const plannedSeam = schedulerSession.pendingSeam!.seamAudioTime;
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        for (
            let index = 0;
            index < 4 && hardware.now + 0.02 < plannedSeam && playheadClockRef.beat + 0.04 < 12;
            index++
        ) {
            await tick(0.01);
        }
        expect(hardware.now).toBeLessThan(plannedSeam);
        const oldPair = structuredClone(playheadClockRef);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 210 } }, { skipUndo: true });
        await executeAppAction(
            { type: 'setLoopRegion', payload: { startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        await tick(0.01);
        const editClock = hardware.now;
        expect(editClock).toBeLessThan(plannedSeam);
        const incomingBeat = playheadClockRef.beat;
        const dyingEndBeat = oldPair.beat + (editClock - oldPair.audioTimeSeconds) * 2;
        const soundedWrapsAtEdit = playheadWrapCountRef.current;
        // Every seam the audio crosses counts and stages its own pass, several
        // per tick in a region this short, so wait for the capture to cover the
        // third pass (the PCM trails the clock by the input latency) rather
        // than for a number of ticks.
        const thirdPassEnd = editClock + ((12 - incomingBeat) * 60) / 210 + ((12 - 11.9) * 60) / 210;
        await advanceUntil(
            () =>
                lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 3 &&
                playheadWrapCountRef.current >= soundedWrapsAtEdit + 3 &&
                hardware.now - hardware.latencySeconds >= thirdPassEnd
        );
        const second = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[1]!;
        const third = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[2]!;
        await stopActiveRecording();
        flushAutomergeStorageWrites();
        const firstPassDepthSeconds = hardware.latencySeconds + preRollSeconds;
        expect(lane().takes.find((take) => take.id === first.id)?.endBeat).toBeCloseTo(dyingEndBeat, 10);
        expect(lane().takes.find((take) => take.id === first.id)?.passDepthSeconds).toBeCloseTo(
            firstPassDepthSeconds,
            10
        );
        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: dyingEndBeat },
            },
            { skipUndo: true }
        );
        const selectedFirst = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 10
        )!;
        const firstSourceSeconds = ((selectedFirst.audioOffsetBeats ?? 0) * 60) / 210;
        expect(firstSourceSeconds).toBeCloseTo(firstPassDepthSeconds, 10);
        const firstMedia = selectedFirst.audioBufferId && audioBufferCache.get(selectedFirst.audioBufferId);
        expect(firstMedia && firstMedia.getChannelData(0)[Math.round(firstSourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(firstPassDepthSeconds * hardware.sampleRate)
        );
        const placedSecond = lane().takes.find((take) => take.id === second.id)!;
        const expectedDepth = editClock - hardware.zeroFrame / hardware.sampleRate + hardware.latencySeconds;
        expect(placedSecond.passDepthSeconds).toBeCloseTo(expectedDepth, 10);
        expect(
            getCrdtDoc<Project>('root')!.takeLanes.lanes[0]!.takes.find((take) => take.id === second.id)
                ?.passDepthSeconds
        ).toBeCloseTo(expectedDepth, 10);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === placedSecond.startBeat
        )!;
        const sourceSeconds = ((selected.audioOffsetBeats ?? 0) * 60) / 210;
        expect(sourceSeconds).toBeCloseTo(expectedDepth, 10);
        const media = selected.audioBufferId && audioBufferCache.get(selected.audioBufferId);
        expect(media && media.getChannelData(0)[Math.round(sourceSeconds * hardware.sampleRate)]).toBe(
            Math.round(expectedDepth * hardware.sampleRate)
        );
        const thirdDepth = expectedDepth + ((12 - incomingBeat) * 60) / 210;
        expect(lane().takes.find((take) => take.id === third.id)?.passDepthSeconds).toBeCloseTo(thirdDepth, 10);
        expect(thirdDepth).toBeGreaterThan(expectedDepth);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: third.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const selectedThird = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 11.9
        )!;
        const thirdSource = ((selectedThird.audioOffsetBeats ?? 0) * 60) / 210;
        expect(thirdSource).toBeCloseTo(thirdDepth, 10);
        expect(media && media.getChannelData(0)[Math.round(thirdSource * hardware.sampleRate)]).toBe(
            Math.round(thirdDepth * hardware.sampleRate)
        );
        const committedTakes = structuredClone(lane().takes);
        const committedClip = structuredClone(recordedClips()[0]);
        await undo();
        flushAutomergeStorageWrites();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        flushAutomergeStorageWrites();
        expect(recordedClips()).toEqual([committedClip]);
        expect(lane().takes).toEqual(committedTakes);
        expectProjectProjection();
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: third.id, startBeat: 11.9, endBeat: 12 } },
            { skipUndo: true }
        );
        const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
            (clip) => clip.regionStartBeat === 11.9
        )!;
        expect(((replayed.audioOffsetBeats ?? 0) * 60) / 210).toBeCloseTo(thirdDepth, 10);
        expect(replayed.audioBufferId).toBe(selectedThird.audioBufferId);
    });

    it('retires a planned boundary when a follow action relocates its recording before the seam sounds', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        await advanceUntil(() => schedulerSession.pendingSeam !== null);
        const first = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        const previousPair = structuredClone(playheadClockRef);
        hardware.followJump = 10;
        await tick(0.01);
        const jumpClock = hardware.now;
        hardware.followJump = null;
        const dyingBeat = previousPair.beat + (jumpClock - previousPair.audioTimeSeconds) * 2;
        expect(schedulerSession.pendingSeam).toBeNull();
        await advanceUntil(() => lane().takes.filter((take) => take.sourceOffsetBeats !== undefined).length >= 2);
        const second = lane().takes.filter((take) => take.sourceOffsetBeats !== undefined)[1]!;
        await stopActiveRecording();
        expect(lane().takes.find((take) => take.id === first.id)?.endBeat).toBeCloseTo(dyingBeat, 10);
        expect(lane().takes.find((take) => take.id === second.id)?.startBeat).toBe(10);
        expect(lane().takes.find((take) => take.id === second.id)?.passDepthSeconds).toBeCloseTo(
            jumpClock - hardware.zeroFrame / hardware.sampleRate + hardware.latencySeconds,
            10
        );
        expectProjectProjection();
    });

    it.each(['stop', 'pause', 'seek', 'record', 'automatic'] as const)(
        '%s retires the unsounded planned tail at its physical capture end',
        async (ending) => {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const planned = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
            const endingBeat = playheadClockRef.beat;
            expect(hardware.now).toBeLessThan(schedulerSession.pendingSeam!.seamAudioTime);
            if (ending === 'stop') {
                await stopPlayback();
            } else if (ending === 'pause') {
                pausePlayback();
            } else if (ending === 'seek') {
                await executePlayheadSeek(16);
            } else if (ending === 'automatic') {
                finalizeAutomaticRecording(12);
                await stopActiveRecording();
            } else {
                toggleRecording();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const committed = lane().takes.find((take) => take.id === planned.id)!;
            expect(committed.endBeat).toBeCloseTo(endingBeat - hardware.latencySeconds * 2, 10);
            expect(committed.passDepthSeconds).toBeCloseTo(0.1 + preRollSeconds, 10);
            expect((committed.endBeat - committed.startBeat) / 2 + committed.passDepthSeconds!).toBeCloseTo(
                hardware.buffer!.duration,
                10
            );
            expectProjectProjection();
            const raw = getCrdtDoc<Project>('root')!.takeLanes.lanes[0]!.takes.find((take) => take.id === planned.id)!;
            expect(raw).toEqual(committed);
        }
    );

    it.each(['stop', 'pause'] as const)(
        '%s between scheduler ticks ends the closing pass on its last captured frame',
        async (ending) => {
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await advanceUntil(() => playheadWrapCountRef.current >= 2 && playheadClockRef.beat >= 9);
            // The gesture lands part-way to the next tick: the published beat
            // is the last tick's, and the audio clock has moved on since.
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const closing = lane().takes.reduce((latest, take) =>
                (take.passDepthSeconds ?? -1) > (latest.passDepthSeconds ?? -1) ? take : latest
            );
            // Capture stops at the gesture, so its last frame sounds one
            // recording latency before the gesture beat.
            expect(closing.startBeat).toBe(8);
            expect(closing.endBeat).toBeCloseTo(gestureBeat - hardware.latencySeconds * 2, 6);
            expect(closing.passSourceEndSeconds).toBeCloseTo(hardware.buffer!.duration, 10);
            expectProjectProjection();
        }
    );

    it.each(['stop', 'pause'] as const)(
        '%s between scheduler ticks ends an unwrapped punch take on its last captured frame',
        async (ending) => {
            // Under the tick's age, so a clip closed on the published beat would
            // cut captured PCM the latency-compensated capture end still holds.
            hardware.latencySeconds = 0.01;
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false });
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1 && playheadClockRef.beat >= 10);
            expect(transportStore.value?.isRecording).toBe(true);
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const capturedEndBeat = gestureBeat - hardware.latencySeconds * 2;
            expect(recordedClips()).toHaveLength(1);
            expect(recordedClips()[0]!.endBeat).toBeCloseTo(capturedEndBeat, 6);
            expectFlatTakesOnClip(recordedClips()[0]!);
            expectProjectProjection();
        }
    );

    it.each(['stop', 'pause'] as const)(
        'an ordinary %s between scheduler ticks leaves the flat take on the latency-compensated clip',
        async (ending) => {
            hardware.latencySeconds = 0.01;
            transportStore.set({ ...transportStore.value!, isLooping: false });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await advanceUntil(() => hardware.starts === 1 && playheadClockRef.beat >= 9.5);
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const clip = recordedClips()[0]!;
            // The recorder opened the take on the record point, beat 8; the
            // compensated clip starts elsewhere, so an unfitted take would show it.
            expect(clip.startBeat).not.toBeCloseTo(8, 3);
            expect(clip.endBeat).toBeCloseTo(gestureBeat - hardware.latencySeconds * 2, 6);
            expectFlatTakesOnClip(clip);
            expectProjectProjection();
        }
    );

    it.each([
        { kind: 'midi', ending: 'stop', lastTickBeat: 11.45 },
        { kind: 'midi', ending: 'pause', lastTickBeat: 11.45 },
        { kind: 'audio', ending: 'stop', lastTickBeat: 11.45 },
        { kind: 'audio', ending: 'pause', lastTickBeat: 11.45 },
        { kind: 'midi', ending: 'stop', lastTickBeat: 11.3 },
        { kind: 'midi', ending: 'pause', lastTickBeat: 11.3 },
        { kind: 'audio', ending: 'stop', lastTickBeat: 11.3 },
        { kind: 'audio', ending: 'pause', lastTickBeat: 11.3 },
    ] as const)(
        'a $kind punch $ending 0.04 s after a tick at $lastTickBeat closes no later than the punch-out',
        async ({ kind, ending, lastTickBeat }) => {
            const punchOutBeat = 11.5;
            hardware.latencySeconds = 0.01;
            let trackId = TRACK_ID;
            if (kind === 'midi') {
                trackId = 'punch-out-midi';
                await executeAppAction(
                    { type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } },
                    { skipUndo: true }
                );
                await executeAppAction(
                    { type: 'addTrack', payload: { id: trackId, kind: 'midi', name: 'Punch-out MIDI' } },
                    { skipUndo: true }
                );
                await executeAppAction({ type: 'armTrack', payload: { trackId, armed: true } }, { skipUndo: true });
            }
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: punchOutBeat } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false });
            startPlayheadScheduler();
            await advanceUntil(() => playheadClockRef.beat + TICK_SECONDS * 2 > lastTickBeat);
            if (playheadClockRef.beat < lastTickBeat) {
                await tick((lastTickBeat - playheadClockRef.beat) / 2);
            }
            expect(playheadClockRef.beat).toBeCloseTo(lastTickBeat, 10);
            expect(transportStore.value?.isRecording).toBe(true);
            // The audio clock moves on with no tick: a gesture past 11.5 lands
            // before the tick that would fire the punch-out.
            hardware.now += 0.04;
            const gestureBeat = lastTickBeat + 0.08;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
                await recordingLifecycle.waitForClosing();
            }
            await recordingLifecycle.waitForCommits();
            const clips = trackStore.value!.tracks.find((track) => track.id === trackId)!.clips;
            expect(clips).toHaveLength(1);
            if (kind === 'midi') {
                const closingBeat = Math.min(gestureBeat, punchOutBeat);
                expect(clips[0]!.endBeat).toBeCloseTo(closingBeat, 10);
                const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === trackId)!.takes;
                expect(takes).toHaveLength(1);
                expect(takes[0]!.endBeat).toBeCloseTo(closingBeat, 10);
            } else {
                expect(clips[0]!.audioBufferId).toBeTruthy();
                const capturedEndBeat = gestureBeat - hardware.latencySeconds * 2;
                expect(clips[0]!.endBeat).toBeCloseTo(Math.min(capturedEndBeat, punchOutBeat), 6);
                expectFlatTakesOnClip(clips[0]!);
            }
            expectProjectProjection();
        }
    );

    it('bounds uncomped ordinary Stop playback before any planned seam despite excess drain', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
        await advanceUntil(() => playheadClockRef.beat >= 9.5);
        expect(schedulerSession.pendingSeam).toBeNull();
        const intendedEnd = playheadClockRef.beat;
        hardware.drainSeconds = 1;
        await stopActiveRecording();
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBeCloseTo(intendedEnd, 10);
        expect(resolveClipsWithComping(TRACK_ID, recordedClips())[0]?.endBeat).toBeCloseTo(intendedEnd, 10);
        expect(hardware.buffer!.duration).toBeCloseTo((intendedEnd - 8) / 2 + 1 + preRollSeconds, 10);
        expect(hardware.buffer!.getChannelData(0).at(-1)).toBe(hardware.buffer!.length - 1);
        await expectUncompedSourceEnding(intendedEnd);
        expectProjectProjection();
    });

    it.each([
        { route: 'manual', completionTempo: 60 },
        { route: 'automatic', completionTempo: 60 },
        { route: 'manual', completionTempo: 120 },
        { route: 'automatic', completionTempo: 120 },
    ] as const)(
        '$route keeps the intended pending-tail end through a delayed excess drain at $completionTempo BPM',
        async ({ route, completionTempo }) => {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const planned = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
            const intendedEnd = route === 'automatic' ? 11.8 : playheadClockRef.beat;
            let release!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            hardware.drainSeconds = 1;
            if (route === 'automatic') {
                finalizeAutomaticRecording(intendedEnd);
            }
            const stopping = stopActiveRecording();
            expect(activeRecordingRef.current).toEqual([]);
            await executeAppAction({ type: 'setTempo', payload: { bpm: completionTempo } }, { skipUndo: true });
            hardware.now += 1;
            release();
            await stopping;
            const committed = lane().takes.find((take) => take.id === planned.id)!;
            const firstPassDepthSeconds = 0.1 + preRollSeconds;
            const intendedSourceEnd = firstPassDepthSeconds + (intendedEnd - 10) / 2;
            const expectedEnd = Math.min(
                intendedEnd,
                10 + ((intendedSourceEnd - firstPassDepthSeconds) * completionTempo) / 60
            );
            expect(committed.endBeat).toBeCloseTo(expectedEnd, 10);
            expect(committed.passSourceEndSeconds).toBeCloseTo(intendedSourceEnd, 10);
            expect(committed.passSourceEndSeconds!).toBeLessThan(hardware.buffer!.duration);
            if (completionTempo === 120) {
                expect(resolveClipsWithComping(TRACK_ID, recordedClips())[0]?.endBeat).toBeCloseTo(intendedEnd, 10);
                await expectUncompedSourceEnding(intendedEnd);
            }
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: committed.id, startBeat: 10, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            const terminalFileSeconds =
                ((selected.audioOffsetBeats ?? 0) * 60) / completionTempo +
                ((selected.regionEndBeat - selected.regionStartBeat) * 60) / completionTempo;
            const expectedCompFileEnd = Math.min(
                intendedSourceEnd,
                firstPassDepthSeconds + ((intendedEnd - 10) * 60) / completionTempo
            );
            expect(terminalFileSeconds).toBeCloseTo(expectedCompFileEnd, 10);
            expect(Math.round(terminalFileSeconds * hardware.sampleRate) - 1).toBeLessThan(hardware.buffer!.length);
            expect(selected.regionEndBeat).toBeCloseTo(expectedEnd, 10);
            expect(committed.passDepthSeconds).toBeCloseTo(firstPassDepthSeconds, 10);
            expectProjectProjection();
            const committedClip = structuredClone(recordedClips()[0]);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            expectProjectProjection();
        }
    );

    it.each(['stop', 'pause'] as const)(
        'finalizes a manual MIDI %s on its between-tick receipt and keeps one undoable entry',
        async (ending) => {
            const midiId = 'manual-midi';
            await executeAppAction(
                { type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Manual MIDI' } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
            hardware.now = 51;
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false, playheadPosition: 10 });
            playheadPositionRef.current = 10;
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.9375);
            expect(playheadPositionRef.current).toBeCloseTo(11.875, 10);
            hardware.now = 51.9625;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
                await recordingLifecycle.waitForClosing();
            }

            const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
            expect(clips).toHaveLength(1);
            expect(clips[0]!.startBeat).toBe(10);
            expect(clips[0]!.endBeat).toBeCloseTo(11.925, 10);
            const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === midiId)!.takes;
            expect(takes).toHaveLength(1);
            expect(takes[0]!.endBeat).toBeCloseTo(11.925, 10);
            expect(hardware.starts).toBe(0);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.past[0]).toMatchObject({
                kind: 'action',
                action: { type: 'commitRecording' },
            });
            expectProjectProjection();
            await undo();
            expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
            await redo();
            expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
            expectProjectProjection();
        }
    );

    it.each<{
        editOut: boolean;
        nativeCursor: boolean;
        latency: number;
        mixed: boolean;
        interleave: boolean;
        nearOut?: 'release' | 'held';
        openEnding?: 'manual' | 'reachable' | 'native-pending' | 'delayed-start';
        settlement?:
            | 'remove-before'
            | 'remove-after'
            | 'edit'
            | 'all-remove'
            | 'remove-abort'
            | 'replace'
            | 'ambiguous'
            | 'replace-before'
            | 'root-aba'
            | 'audio-failed'
            | 'unstarted'
            | 'recovery'
            | 'recovery-unsounded'
            | 'recovery-unsounded-stop';
    }>([
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: false, interleave: false },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: true, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0.03, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: true, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: true, interleave: true },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-before' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-after' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'edit' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'all-remove' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, settlement: 'all-remove' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-abort' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'replace' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'ambiguous' },
        {
            editOut: false,
            nativeCursor: false,
            latency: 0,
            mixed: true,
            interleave: true,
            settlement: 'replace-before',
        },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'root-aba' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'audio-failed' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'unstarted' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: true, interleave: false, settlement: 'recovery' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, nearOut: 'release' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, nearOut: 'held' },
        { editOut: false, nativeCursor: false, latency: 0.03, mixed: false, interleave: false, nearOut: 'release' },
        { editOut: false, nativeCursor: false, latency: 0.03, mixed: false, interleave: false, nearOut: 'held' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, openEnding: 'manual' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, openEnding: 'reachable' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false, openEnding: 'manual' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false, openEnding: 'reachable' },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: false,
            interleave: false,
            openEnding: 'native-pending',
        },
        {
            editOut: false,
            nativeCursor: false,
            latency: 0,
            mixed: true,
            interleave: false,
            openEnding: 'delayed-start',
        },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: true,
            interleave: false,
            settlement: 'recovery-unsounded',
        },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: true,
            interleave: false,
            settlement: 'recovery-unsounded-stop',
        },
    ])(
        'seals a held MIDI note at the admitted automatic punch out with edited out=$editOut native=$nativeCursor latency=$latency mixed=$mixed interleave=$interleave settlement=$settlement near=$nearOut open=$openEnding',
        async ({ editOut, nativeCursor, latency, mixed, interleave, settlement, nearOut, openEnding }) => {
            const midiId = `held-punch-midi-${editOut}-${nativeCursor}-${latency}-${mixed}-${interleave}`;
            const terminalGate = interleave ? Promise.withResolvers<void>() : null;
            const initialReady = openEnding === 'delayed-start' ? Promise.withResolvers<void>() : null;
            let pendingPlayback: Promise<void> | null = null;
            let foreignEntryId: string | undefined;
            let successorDocument: string | null = null;
            const admittedOut = openEnding ? 14 : 11.03;
            let expectedRecoveryMidiEnd = admittedOut - 10;
            hardware.latencySeconds = latency;
            hardware.refuseCapture = settlement === 'unstarted';
            await executeAppAction(
                { type: 'armTrack', payload: { trackId: TRACK_ID, armed: mixed } },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Held punch MIDI' } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: admittedOut } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            setRecordingMidiAdmissionPort({
                admitRecordingMidiNoteOn,
                admitRecordingMidiNoteOff,
                admitRecordingMidiExpression,
                findOpenRecordingMidiAdmission,
                findOpenRecordingMidiMemberAdmission,
                getRecordingMidiAdmission,
                retireRecordingMidiAdmission,
                takeOwnsRecordingRoot,
                recordingMidiSourceBeatAt,
                isRecordingMidiInputExcluded,
            });
            setMonitoredSynthVoicePort(prepareMonitoredSynthVoice);
            const audioEngine = readAudioEngine();
            const contextDescriptors = Object.getOwnPropertyDescriptors(audioEngine.context);
            const platform = createMockAudioContext();
            Object.defineProperties(audioEngine.context, Object.getOwnPropertyDescriptors(platform));
            Object.defineProperties(audioEngine.context, {
                currentTime: { configurable: true, get: () => hardware.now },
                baseLatency: { configurable: true, value: latency },
                outputLatency: { configurable: true, value: 0 },
            });
            setMidiInputTrack(midiId);
            try {
                if (nativeCursor) {
                    hardware.nativeCursorBeat = (now) => 10.25 + (now - 51) * 2;
                    if (openEnding) {
                        hardware.nativeCursorBeat = (now) => 8 + ((2.25 + (now - 51) * 2) % 4);
                    }
                    hardware.nativeTimingUnavailable = openEnding === 'native-pending';
                    setGestureClockSource({
                        getAudioTimeSeconds: () => hardware.now,
                        readNativeCursorBeats: () =>
                            hardware.nativeCursorBeat!(hardware.nativeAudibleNow ?? hardware.now),
                    });
                }
                if (initialReady) {
                    hardware.admissionGate = initialReady.promise;
                    transportStore.set({ ...transportStore.value!, isPlaying: false, playheadPosition: 10 });
                    playheadClockRef.beat = 10;
                    playheadClockRef.audioTimeSeconds = hardware.now;
                    playheadPositionRef.current = 10;
                    pendingPlayback = startPlayback();
                    await vi.waitFor(() => expect(hardware.starts).toBe(1));
                    expect(schedulerSession.automaticPunch?.read().status).toBe('pending');
                    await triggerLiveNoteOn(0, 63, 100);
                    await triggerLiveNoteOff(0, 63);
                    expect(activeRecordingRef.midiAdmissions).toEqual([]);
                    initialReady.resolve();
                    await pendingPlayback;
                    expect(isRecordingMidiInputExcluded(hardware.now, midiId)).toBe(true);
                    await tick(0.125);
                } else {
                    transportStore.set({ ...transportStore.value!, isPlaying: true });
                    startPlayheadScheduler();
                    await advanceUntil(() => transportStore.value?.isRecording === true);
                }
                if (nearOut) {
                    // Thirty milliseconds of lead-in needs a closer physical onset to
                    // discriminate the same 1/16-beat floor after compensation.
                    const inputBeat = latency > 0 ? 11.0299 : 11.02;
                    const current = captureEventPositionAt({ audioTime: hardware.now });
                    await tick((inputBeat - current.beat) / 2);
                    expect(captureEventPositionAt({ audioTime: hardware.now }).beat).toBeCloseTo(inputBeat, 10);
                } else if (latency === 0) {
                    await tick(0.125);
                }
                if (openEnding === 'native-pending') {
                    await triggerLiveNoteOn(0, 63, 100);
                    await triggerLiveNoteOff(0, 63);
                    expect(activeRecordingRef.midiAdmissions).toEqual([]);
                    expect(midiStore.value!.notesByClipId[activeRecordingRef.current[0]!] ?? []).toEqual([]);
                    hardware.nativeTimingUnavailable = false;
                    await tick();
                }
                const onsetBeat = nativeCursor ? hardware.nativeCursorBeat!(hardware.now) : null;
                if (nativeCursor) {
                    // Input must retain its accepted native cursor even when the
                    // browser scheduling position deliberately names another beat.
                    playheadClockRef.beat = 8;
                    playheadClockRef.audioTimeSeconds = hardware.now;
                    if (!openEnding) {
                        expect(onsetBeat).toBeCloseTo(10.5, 10);
                    }
                }
                await triggerLiveNoteOn(0, 64, 100);
                expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
                if (openEnding) {
                    const clipId = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]!.id;
                    await tick(0.125);
                    await triggerLiveNoteOff(0, 64);
                    const firstWrap = playheadWrapCountRef.current;
                    await advanceUntil(
                        () =>
                            playheadWrapCountRef.current > firstWrap &&
                            captureEventPositionAt({ audioTime: hardware.now }).beat >= 8.25
                    );
                    await triggerLiveNoteOn(0, 67, 100);
                    expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
                    let expectedEnd: number;
                    if (openEnding === 'reachable') {
                        const adoptedAt = hardware.now;
                        const adoptedBeat = captureEventPositionAt({ audioTime: hardware.now }).beat;
                        await executeAppAction(
                            { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } },
                            { skipUndo: true }
                        );
                        if (nativeCursor) {
                            hardware.nativeCursorBeat = (now) => adoptedBeat + (now - adoptedAt) * 2;
                        }
                        await tick();
                        await executeAppAction({ type: 'setPunchOut', payload: { beat: 15 } }, { skipUndo: true });
                        await advanceUntil(() => transportStore.value?.isRecording === false);
                        expectedEnd = 2 + (14 - 8);
                    } else {
                        await tick(0.125);
                        const stopPosition = captureEventPositionAt({ audioTime: hardware.now });
                        expectedEnd = 2 + (stopPosition.beat - 8);
                        await stopActiveRecording();
                    }
                    await recordingLifecycle.waitForCommits();
                    const clips = structuredClone(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips);
                    const notes = structuredClone(midiStore.value!.notesByClipId[clipId]!);
                    expect(notes.map((note) => [note.pitch, note.recordingPassIndex])).toEqual([
                        [64, 0],
                        [67, 1],
                    ]);
                    expect(notes[1]!.startBeat + notes[1]!.duration).toBeCloseTo(expectedEnd, 10);
                    if (openEnding === 'reachable') {
                        expect(clips[0]!.endBeat).toBe(14);
                    }
                    expect(undoHistoryStore.value!.past).toHaveLength(mixed ? 2 : 1);
                    await triggerLiveNoteOff(0, 67);
                    expect(midiStore.value!.notesByClipId[clipId]).toEqual(notes);
                    expectProjectProjection();
                    const audio = mixed ? structuredClone(recordedClips()) : null;
                    await undo();
                    if (mixed) {
                        expect(recordedClips()).toEqual([]);
                    }
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(midiStore.value!.notesByClipId[clipId] ?? []).toEqual([]);
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
                    expect(midiStore.value!.notesByClipId[clipId]).toEqual(notes);
                    if (audio) {
                        expect(recordedClips()).toEqual(audio);
                    }
                    return;
                }
                if (nearOut === 'release') {
                    hardware.now += latency > 0 ? 0.000025 : 0.001;
                    await triggerLiveNoteOff(0, 64);
                }
                if (editOut) {
                    await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.53 } }, { skipUndo: true });
                }
                if (latency > 0) {
                    const bound = schedulerSession.automaticPunch?.read();
                    if (bound?.status !== 'bounded') {
                        throw new Error('Missing latency punch ending');
                    }
                    hardware.now = bound.ending.contextSeconds + 0.01;
                    await triggerLiveNoteOn(0, 65, 100);
                    await triggerLiveNoteOff(0, 65);
                    await triggerLiveNoteOff(0, 64);
                }
                const ownedMidiClipId = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]!.id;
                if (settlement === 'audio-failed') {
                    const terminal = hardware.terminal;
                    expect(terminal).not.toBeNull();
                    hardware.terminal = null;
                    terminal!({ kind: 'failed', reason: 'worker-error' });
                }
                if (
                    settlement === 'recovery' ||
                    settlement === 'recovery-unsounded' ||
                    settlement === 'recovery-unsounded-stop'
                ) {
                    hardware.nativeWraps += 1;
                    hardware.nativeAdmissionSerial += 1;
                    if (settlement === 'recovery-unsounded' || settlement === 'recovery-unsounded-stop') {
                        const bound = schedulerSession.automaticPunch?.read();
                        if (bound?.status !== 'bounded') {
                            throw new Error('Missing native MIDI target');
                        }
                        hardware.nativeAudibleNow = bound.ending.contextSeconds - 0.1;
                        if (settlement === 'recovery-unsounded-stop') {
                            hardware.now = bound.ending.contextSeconds + TICK_SECONDS;
                            const accepted = captureEventPositionAt({ audioTime: hardware.now });
                            expect(accepted.beat).toBeLessThan(admittedOut);
                            expectedRecoveryMidiEnd = accepted.beat - 10;
                            await stopActiveRecording();
                        } else {
                            await tick(bound.ending.contextSeconds - hardware.now + TICK_SECONDS);
                        }
                        expect(hardware.now).toBeGreaterThan(bound.ending.contextSeconds);
                        expect(captureEventPositionAt({ audioTime: hardware.now }).beat).toBeLessThan(admittedOut);
                        if (settlement !== 'recovery-unsounded-stop') {
                            expect(transportStore.value!.isRecording).toBe(true);
                            expect(hardware.flushes).toBe(0);
                            hardware.nativeAudibleNow = hardware.now;
                        }
                    }
                }
                if (settlement === 'remove-abort') {
                    const result = await executeAppActionBatch(
                        [
                            { type: 'removeTrack', payload: { trackId: midiId } },
                            { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#123456' } },
                        ],
                        { shouldExecute: () => trackStore.value!.tracks.some((track) => track.id === midiId) }
                    );
                    expect(result.status).toBe('cancelled');
                    expect(getCrdtDoc<Project>('root')!.tracks.tracks.some((track) => track.id === midiId)).toBe(true);
                    await triggerLiveNoteOn(0, 65, 100);
                    expect(
                        activeRecordingRef.midiAdmissions.filter((admission) => admission.clipId === ownedMidiClipId)
                    ).toHaveLength(2);
                    await triggerLiveNoteOff(0, 65);
                }
                if (settlement === 'replace-before') {
                    flushAutomergeStorageWrites();
                    await executeAppAction({ type: 'removeClip', payload: { clipId: ownedMidiClipId } });
                    await executeAppAction({
                        type: 'addClip',
                        payload: {
                            id: ownedMidiClipId,
                            trackId: midiId,
                            startBeat: 20,
                            endBeat: 24,
                            name: 'Replacement same ID',
                            type: 'midi',
                        },
                    });
                    await triggerLiveNoteOn(0, 65, 100);
                    await triggerLiveNoteOff(0, 65);
                    await triggerLiveNoteOff(0, 64);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId] ?? []).toEqual([]);
                }
                if (settlement === 'all-remove') {
                    await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                    if (mixed) {
                        await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } });
                    }
                    await stopActiveRecording();
                    expect(transportStore.value!.isRecording).toBe(false);
                    expect(activeRecordingRef.current).toEqual([]);
                    expect(undoHistoryStore.value!.past).toHaveLength(mixed ? 2 : 1);
                    expect(trackStore.value!.tracks.flatMap((track) => track.clips)).toEqual([]);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toBeUndefined();
                    expect(takeLaneStore.value!.lanes).toEqual([]);
                    expectProjectProjection();
                    return;
                }
                if (settlement === 'remove-before') {
                    await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                }
                if (terminalGate) {
                    const bound = schedulerSession.automaticPunch?.read();
                    if (bound?.status !== 'bounded') {
                        throw new Error('Missing mixed punch ending');
                    }
                    hardware.flushGate = terminalGate.promise;
                    const closingTick = tick(bound.ending.contextSeconds - hardware.now + TICK_SECONDS);
                    await vi.waitFor(() => expect(hardware.flushes).toBe(1));
                    if (settlement === 'root-aba') {
                        flushAutomergeStorageWrites();
                        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                        successorDocument = JSON.stringify(getCrdtDoc('root'));
                    } else if (settlement === 'ambiguous') {
                        let failNextPublication = true;
                        configureAutomergeStoragePort({
                            getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                            getDocHeads: (docId) => getHeads(getCrdtDoc<Record<string, unknown>>(docId)!),
                            hasDoc: (docId) => !!getCrdtDoc(docId),
                            getSemanticMessage: () => undefined,
                            mutateDoc: ({
                                docId,
                                changedKeys,
                                changeFn,
                                beforeChange,
                                message,
                                snapshotTransaction,
                            }) => {
                                mutateCrdtDoc({
                                    id: docId,
                                    changeFn,
                                    beforeChange,
                                    message,
                                    snapshotTransaction,
                                    localSlots: changedKeys,
                                });
                                if (failNextPublication) {
                                    failNextPublication = false;
                                    throw new Error(
                                        'controlled observer failure after actual mixed recording publication'
                                    );
                                }
                            },
                        });
                    } else if (settlement === 'replace') {
                        await executeAppAction({ type: 'removeClip', payload: { clipId: ownedMidiClipId } });
                        await executeAppAction({
                            type: 'addClip',
                            payload: {
                                id: ownedMidiClipId,
                                trackId: midiId,
                                startBeat: 20,
                                endBeat: 24,
                                name: 'Replacement same ID',
                                type: 'midi',
                            },
                        });
                    } else if (settlement === 'remove-after') {
                        await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                    } else if (settlement === 'edit') {
                        await executeAppAction({
                            type: 'moveClip',
                            payload: { clipId: ownedMidiClipId, trackId: midiId, startBeat: 20 },
                        });
                    } else if (!settlement) {
                        await executeAppAction({
                            type: 'setTrackColor',
                            payload: { trackId: midiId, color: '#123456' },
                        });
                        foreignEntryId = undoHistoryStore.value?.past.at(-1)?.id;
                    }
                    terminalGate.resolve();
                    await closingTick;
                }
                await advanceUntil(() => transportStore.value?.isRecording === false);
                await recordingLifecycle.waitForCommits();
                flushAutomergeStorageWrites();
                if (
                    settlement === 'audio-failed' ||
                    settlement === 'unstarted' ||
                    settlement === 'recovery' ||
                    settlement === 'recovery-unsounded' ||
                    settlement === 'recovery-unsounded-stop'
                ) {
                    const midiClips = structuredClone(
                        trackStore.value!.tracks.find((track) => track.id === midiId)!.clips
                    );
                    const notes = structuredClone(midiStore.value!.notesByClipId[ownedMidiClipId] ?? []);
                    expect(midiClips).toHaveLength(1);
                    expect(notes).toHaveLength(1);
                    expect(notes[0]!.startBeat + notes[0]!.duration).toBeCloseTo(expectedRecoveryMidiEnd, 10);
                    let audio = null;
                    if (
                        settlement === 'recovery' ||
                        settlement === 'recovery-unsounded' ||
                        settlement === 'recovery-unsounded-stop'
                    ) {
                        audio = structuredClone(recordedClips()[0]!);
                        expect(audio).toMatchObject({ startBeat: 0, muted: true, audioOffsetBeats: 0 });
                        const media = audioBufferCache.get(audio.audioBufferId!)!;
                        expect(media).toBe(hardware.buffer);
                        expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
                        expect(notifyUser).toHaveBeenCalledWith(
                            'Audio kept as a muted recording. Align it before playback, then save your project.',
                            'warning'
                        );
                    } else {
                        expect(recordedClips()).toEqual([]);
                        expect(hardware.buffer).toBeNull();
                    }
                    expect(undoHistoryStore.value!.past).toHaveLength(
                        settlement === 'recovery' ||
                            settlement === 'recovery-unsounded' ||
                            settlement === 'recovery-unsounded-stop'
                            ? 2
                            : 1
                    );
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(takeLaneStore.value!.lanes).toEqual([]);
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(midiClips);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toEqual(notes);
                    if (audio) {
                        expect(recordedClips()).toEqual([audio]);
                    }
                    expectProjectProjection();
                    return;
                }
                if (settlement === 'root-aba') {
                    expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
                    expect(undoHistoryStore.value!.past).toEqual([]);
                    expect(notifyUser).toHaveBeenCalledWith(
                        'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
                        'warning'
                    );
                    return;
                }
                if (settlement === 'remove-abort') {
                    // The aborted removal owns no history and the original gesture still publishes.
                    expect(undoHistoryStore.value!.past).toHaveLength(2);
                    const groupIds = undoHistoryStore.value!.past.map((entry) => entry.groupId);
                    expect(groupIds[0]).toMatch(/^recording-/);
                    expect(new Set(groupIds).size).toBe(1);
                }
                if (settlement && settlement !== 'remove-abort') {
                    expect(recordedClips()).toHaveLength(1);
                    const audio = structuredClone(recordedClips()[0]!);
                    expect(audio.endBeat).toBe(admittedOut);
                    const frame = Math.round(((admittedOut - 10) / 2) * hardware.sampleRate) - 1;
                    expect(hardware.buffer!.getChannelData(0)[frame]).toBe(frame);
                    if (settlement === 'ambiguous') {
                        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toHaveLength(1);
                        expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toHaveLength(1);
                        expect(notifyUser).toHaveBeenCalledWith(
                            'Recording was kept, but its save or history could not be verified. Keep the project open and check it before continuing.',
                            'warning'
                        );
                        expect(
                            vi
                                .mocked(notifyUser)
                                .mock.calls.filter(([message]) => message.startsWith('Recording was kept'))
                        ).toHaveLength(1);
                        registerCrdtStorageRuntime();
                        expectProjectProjection();
                        return;
                    }
                    if (settlement === 'replace' || settlement === 'replace-before') {
                        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toMatchObject([
                            { id: ownedMidiClipId, startBeat: 20, endBeat: 24, name: 'Replacement same ID' },
                        ]);
                        expect(midiStore.value!.notesByClipId[ownedMidiClipId] ?? []).toEqual([]);
                        expect(undoHistoryStore.value!.past).toHaveLength(3);
                        expectProjectProjection();
                        return;
                    }
                    if (settlement === 'edit') {
                        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]).toMatchObject({
                            id: ownedMidiClipId,
                            startBeat: 20,
                            endBeat: 21.03,
                        });
                        expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toHaveLength(1);
                        expect(notifyUser).toHaveBeenCalledWith(
                            'Recording changed while it was finishing; your current edit was kept.',
                            'warning'
                        );
                    } else {
                        expect(trackStore.value!.tracks.some((track) => track.id === midiId)).toBe(false);
                        expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toBeUndefined();
                    }
                    const history = undoHistoryStore.value!.past;
                    expect(history).toHaveLength(2);
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    await redo();
                    expect(recordedClips()).toEqual([audio]);
                    expectProjectProjection();
                    return;
                }
                const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
                expect(clips).toHaveLength(1);
                const clip = clips[0]!;
                const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
                expect(notes).toHaveLength(settlement === 'remove-abort' ? 2 : 1);
                const note = notes.find((candidate) => candidate.pitch === 64)!;
                if (onsetBeat !== null) {
                    expect(note.startBeat).toBeCloseTo(onsetBeat - clip.startBeat, 10);
                }
                if (latency > 0) {
                    expect(clip.midiOffsetBeats).toBeCloseTo(latency * 2, 10);
                    if (!nearOut) {
                        expect(note.startBeat).toBeCloseTo(0, 10);
                    }
                }
                const sourceOut = admittedOut - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                expect(note.startBeat + note.duration).toBeCloseTo(sourceOut, 10);
                if (nearOut) {
                    expect(note.duration).toBeGreaterThan(0);
                    expect(isValidMidiNoteSnapshot(notes)).toBe(true);
                    const raw = getCrdtDoc<{ midi: NonNullable<typeof midiStore.value> }>('root')!;
                    expect(raw.midi.notesByClipId[clip.id]).toEqual(notes);
                    const exported = projectMidiClipPlayback({ notes, controlChanges: [], clip });
                    expect(exported.notes).toHaveLength(1);
                    expect(exported.notes[0]!.startBeat + exported.notes[0]!.duration).toBeLessThanOrEqual(
                        admittedOut + CLIP_LOOP_WINDOW_BEAT_TOLERANCE
                    );
                }
                expect(clip.endBeat).toBe(admittedOut);
                const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === midiId)!.takes;
                expect(takes).toHaveLength(1);
                expect(takes[0]).toMatchObject({
                    clipId: clip.id,
                    endBeat: admittedOut,
                    recordingPassIndex: note.recordingPassIndex,
                });
                if (!mixed) {
                    expect(undoHistoryStore.value?.past).toHaveLength(1);
                }
                const audio = mixed ? structuredClone(recordedClips()[0]) : null;
                if (audio) {
                    expect(audio.endBeat).toBe(admittedOut);
                    const sourceOutFrame = Math.round(((admittedOut - 10) / 2) * hardware.sampleRate) - 1;
                    expect(hardware.buffer!.getChannelData(0)[sourceOutFrame]).toBe(sourceOutFrame);
                }
                expectProjectProjection();
                const committedNotes = structuredClone(notes);
                const committedClips = structuredClone(clips);
                const committedTakes = structuredClone(takeLaneStore.value);
                await triggerLiveNoteOff(0, 64);
                expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                await undo();
                if (foreignEntryId) {
                    expect(undoHistoryStore.value?.past.some((entry) => entry.id === foreignEntryId)).toBe(true);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                }
                expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                if (mixed) {
                    expect(recordedClips()).toEqual([]);
                }
                expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
                expect(takeLaneStore.value!.lanes).toEqual([]);
                if (foreignEntryId) {
                    await undo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).not.toBe('#123456');
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                }
                await redo();
                expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(committedClips);
                expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                expect(takeLaneStore.value).toEqual(committedTakes);
                if (audio) {
                    expect(recordedClips()).toEqual([audio]);
                }
                expectProjectProjection();
                if (foreignEntryId) {
                    reloadSavedRecordingGeometryWithLiveHistory();
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                    await redo();
                    expect(recordedClips()).toEqual([audio]);
                    expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                    expect(takeLaneStore.value).toEqual(committedTakes);
                }
            } finally {
                initialReady?.resolve();
                await pendingPlayback;
                terminalGate?.resolve();
                await triggerLiveNoteOff(0, 64);
                setMidiInputTrack(null);
                for (const key of Object.keys(audioEngine.context)) {
                    if (!Object.hasOwn(contextDescriptors, key)) {
                        Reflect.deleteProperty(audioEngine.context, key);
                    }
                }
                Object.defineProperties(audioEngine.context, contextDescriptors);
            }
        }
    );

    it('finalizes a MIDI punch without an audio capture and keeps one undoable entry', async () => {
        const midiId = 'punch-midi';
        await executeAppAction({ type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } }, { skipUndo: true });
        await executeAppAction(
            { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Punch MIDI' } },
            { skipUndo: true }
        );
        await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => transportStore.value?.isRecording === true);
        await advanceUntil(() => transportStore.value?.isRecording === false);
        await recordingLifecycle.waitForCommits();
        flushAutomergeStorageWrites();
        const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
        expect(clips).toHaveLength(1);
        expect(clips[0]).toMatchObject({ type: 'midi', startBeat: 10, endBeat: 11 });
        expect(clips[0]).not.toHaveProperty('audioBufferId');
        expect(hardware.starts).toBe(0);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({ kind: 'action', action: { type: 'commitRecording' } });
        expect(getCrdtDoc<Project>('root')!.tracks.tracks).toEqual(trackStore.value!.tracks);
        expectProjectProjection();
        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        await redo();
        flushAutomergeStorageWrites();
        expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
        expect(getCrdtDoc<Project>('root')!.tracks.tracks).toEqual(trackStore.value!.tracks);
        expectProjectProjection();
    });

    it('keeps the actual first pass clock across permission and native roll tempo edits', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.025;
        let admit!: () => void;
        let roll!: () => void;
        hardware.admissionGate = new Promise<void>((resolve) => {
            admit = resolve;
        });
        hardware.rollGate = new Promise<void>((resolve) => {
            roll = resolve;
        });
        toggleRecording();
        await vi.waitFor(() => expect(hardware.starts).toBe(1));
        expect(activeRecordingRef.current).toEqual([]);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 90 } }, { skipUndo: true });
        hardware.now = 50.25;
        admit();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        expect(activeRecordingRef.current).toHaveLength(1);
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        hardware.now = 50.5;
        roll();
        await vi.waitFor(() => expect(schedulerSession.worker).not.toBeNull(), { interval: 1 });
        expect(playheadClockRef).toMatchObject({ beat: 10, audioTimeSeconds: 50.6 });
        await vi.waitFor(() => expect(hardware.now).toBe(50.525), { interval: 1 });
        await advanceUntil(
            () => playheadWrapCountRef.current >= 2 && lane().takes.some((take) => take.sourceOffsetBeats === 2)
        );
        await stopPlayback();
        const second = lane().takes.find((take) => take.sourceOffsetBeats === 2)!;
        expect(second.passDepthSeconds).toBeCloseTo(2.45, 10);
        const [capturedClip] = recordedClips();
        const mediaOrigin = capturedClip!.startBeat - (capturedClip!.audioOffsetBeats ?? 0);
        expect(mediaOrigin).toBeCloseTo(9.55, 10);
        expect(lane().takes.find((take) => take.sourceOffsetBeats === 0)!.passDepthSeconds).toBeCloseTo(0.45, 10);
        await executeAppAction(
            { type: 'setCompRegion', payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 8, endBeat: 12 } },
            { skipUndo: true }
        );
        const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find((clip) => clip.regionStartBeat === 8)!;
        expect(selected.audioOffsetBeats).toBeCloseTo(2.45, 10);
        const frame = Math.round(selected.audioOffsetBeats! * hardware.sampleRate);
        expect(frame).toBe(117600);
        expect(hardware.buffer!.getChannelData(0)[frame]).toBe(117600);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });

    it('places first PCM after native roll at its actual sample-zero time', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        hardware.nativeHold = true;
        let releaseRoll!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseRoll = resolve;
        });
        toggleRecording();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        hardware.now = 50.2;
        releaseRoll();
        await vi.waitFor(() => expect(schedulerSession.worker).not.toBeNull(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.3, 10);

        // startAudioRecording can resolve before worker readiness. Model the
        // worklet's first nonempty block 200 ms after the transport rolls.
        hardware.zeroFrame = Math.round(50.5 * hardware.sampleRate);
        hardware.now = 50.7;
        await stopPlayback();
        const [clip] = recordedClips();
        expect(hardware.buffer?.duration).toBeCloseTo(0.2, 10);
        expect(clip?.startBeat).toBeCloseTo(10.2, 10);
        // #4994 retains a one-beat carrier; its PCM still ends at beat 10.6.
        expect(clip?.endBeat).toBeCloseTo(11.2, 10);
        expect(clip!.startBeat + hardware.buffer!.duration * 2).toBeCloseTo(10.6, 10);
        expect(hardware.buffer!.length).toBe(9600);
        expect(hardware.buffer!.getChannelData(0)[9599]).toBe(9599);
        expect(hardware.buffer!.getChannelData(0)[9600]).toBeUndefined();
        expectProjectProjection();
    });

    it('keeps a sub-cap stopped capture on its physical stop clock while a successor roll stays live', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 8 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.001;
        let releaseOldRoll!: () => void;
        let releaseFlush!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseOldRoll = resolve;
        });
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });

        let successorWorker: typeof schedulerSession.worker = null;
        try {
            toggleRecording();
            await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
            const oldHoldGeneration = schedulerSession.generation;

            hardware.now = 50.2;
            const stopped = stopPlayback();
            const stoppedGeneration = schedulerSession.generation;
            expect(stoppedGeneration).toBeGreaterThan(oldHoldGeneration);
            expect(hardware.flushes).toBe(1);

            hardware.rollGate = null;
            hardware.now = 50.22;
            await startPlayback();
            const successorGeneration = schedulerSession.generation;
            successorWorker = schedulerSession.worker;
            expect(successorGeneration).toBeGreaterThan(stoppedGeneration);
            expect(successorWorker).not.toBeNull();
            expect(playheadClockRef.beat).toBe(8);
            expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.32, 10);

            releaseOldRoll();
            await vi.waitFor(() => expect(hardware.now).toBeCloseTo(50.222, 10), { interval: 1 });
            expect(schedulerSession.generation).toBe(successorGeneration);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(playheadClockRef.beat).toBe(8);
            expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.32, 10);

            releaseFlush();
            await stopped;
        } finally {
            releaseOldRoll();
            releaseFlush();
        }

        const [capturedClip] = recordedClips();
        expect(capturedClip?.startBeat).toBeCloseTo(7.4, 10);
        expect(capturedClip?.endBeat).toBeCloseTo(8.4, 10);
        expect({
            terminalBufferDuration: hardware.buffer?.duration,
            historyActions: undoHistoryStore.value?.past.map((entry) =>
                entry.kind === 'action' ? entry.action.type : entry.kind
            ),
            successorStillPlaying: transportStore.value?.isPlaying,
            successorWorkerStillOwned: schedulerSession.worker === successorWorker,
        }).toEqual({
            terminalBufferDuration: 0.2,
            historyActions: ['commitRecording'],
            successorStillPlaying: true,
            successorWorkerStillOwned: true,
        });
    });

    it.each(['stop', 'pause', 'seek', 'record'] as const)(
        '%s freezes its physical ending while both the old roll and terminal remain held',
        async (ending) => {
            hardware.nativeHold = true;
            hardware.rollContinuationAdvance = 0.001;
            let releaseRoll!: () => void;
            let releaseFlush!: () => void;
            hardware.rollGate = new Promise<void>((resolve) => {
                releaseRoll = resolve;
            });
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            toggleRecording();
            await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
            hardware.now = 50.2;
            let endingPromise: Promise<void | boolean> = Promise.resolve();
            if (ending === 'stop') {
                endingPromise = stopPlayback();
            } else if (ending === 'pause') {
                pausePlayback();
            } else if (ending === 'seek') {
                endingPromise = executePlayheadSeek(16);
            } else {
                toggleRecording();
            }
            expect(hardware.flushes).toBe(1);
            hardware.now = 50.23;
            releaseRoll();
            await vi.waitFor(() => expect(hardware.now).toBeGreaterThan(50.23), { interval: 1 });
            hardware.now = 51;
            releaseFlush();
            await endingPromise;
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const committed = recordedClips()[0]!;
            expect(hardware.buffer?.duration).toBe(0.2);
            expect(committed.startBeat).toBeCloseTo(7.4, 10);
            expect(committed.endBeat).toBeCloseTo(8.4, 10);
            expectProjectProjection();
        }
    );

    it('retains a two-second stopped capture when hold-cap processing is stalled until a successor rolls', async () => {
        const realSetTimeout = globalThis.setTimeout;
        let releaseCap: (() => void) | undefined;
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
            if (delay === 250 && typeof handler === 'function') {
                releaseCap = () => handler(...args);
                return realSetTimeout(() => {}, 30000);
            }
            return realSetTimeout(handler, delay, ...args);
        });
        try {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            hardware.nativeHold = true;
            hardware.rollGate = new Promise<void>(() => {});
            let releaseFlush!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            toggleRecording();
            await vi.waitFor(() => expect(releaseCap).toBeTypeOf('function'), { interval: 1 });
            hardware.now = 52;
            const stopped = stopPlayback();
            hardware.nativeHold = false;
            hardware.now = 70;
            await startPlayback();
            const successorWorker = schedulerSession.worker;
            const successorGeneration = schedulerSession.generation;
            hardware.rollContinuationAdvance = 0.001;
            releaseCap!();
            await vi.waitFor(() => expect(hardware.now).toBeCloseTo(70.001, 10), { interval: 1 });
            releaseFlush();
            await stopped;
            expect(hardware.buffer?.duration).toBe(2);
            expect(recordedClips()[0]?.startBeat).toBeCloseTo(5.8, 10);
            expect(recordedClips()[0]?.endBeat).toBeCloseTo(9.8, 10);
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(schedulerSession.worker).toBe(successorWorker);
            expect(schedulerSession.generation).toBe(successorGeneration);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        } finally {
            timeoutSpy.mockRestore();
        }
    });

    it('commits the sub-cap stopped capture at its stop clock when its terminal lands first', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 8 });
        hardware.nativeHold = true;
        hardware.rollContinuationAdvance = 0.001;
        let releaseOldRoll!: () => void;
        let releaseFlush!: () => void;
        hardware.rollGate = new Promise<void>((resolve) => {
            releaseOldRoll = resolve;
        });
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });

        toggleRecording();
        await vi.waitFor(() => expect(hardware.rollStarts).toBe(1), { interval: 1 });
        hardware.now = 50.2;
        const stopped = stopPlayback();
        releaseFlush();
        await stopped;

        const [capturedClip] = recordedClips();
        expect(hardware.buffer?.duration).toBe(0.2);
        expect(capturedClip?.startBeat).toBeCloseTo(7.4, 10);
        expect(capturedClip?.endBeat).toBeCloseTo(8.4, 10);
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['commitRecording']);

        releaseOldRoll();
        await vi.waitFor(() => expect(hardware.now).toBeCloseTo(50.201, 10), { interval: 1 });
    });

    it.each(['punch', 'manual'] as const)(
        '%s keeps captured pass time when tempo changes during the Stop flush',
        async (route) => {
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
                startPlayheadScheduler();
                await advanceUntil(() => hardware.starts === 1);
            } else {
                hardware.now = 51;
                transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
                playheadPositionRef.current = 10;
                playheadClockRef.beat = 10;
                playheadClockRef.audioTimeSeconds = 51;
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
                startPlayheadScheduler();
            }
            await advanceUntil(
                () => playheadWrapCountRef.current >= 2 && lane().takes.some((take) => take.sourceOffsetBeats === 2)
            );
            await advanceUntil(() => playheadPositionRef.current >= 11);
            expect(hardware.correlation).toEqual({ beat: 10, contextSeconds: 51 });
            let release!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let stopSettled = false;
            const stopped = stopPlayback().then(() => {
                stopSettled = true;
            });
            expect(hardware.flushes).toBe(1);
            expect(activeRecordingRef.current).toEqual([]);
            expect(playheadClockRef).toMatchObject({ beat: 0, audioTimeSeconds: 0 });
            expect(stopSettled).toBe(false);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            // A later map and hardware clock cannot rewrite the already captured
            // correlation. The current map still owns placement of the final clip.
            await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
            hardware.now = 105;
            hardware.latencySeconds = 0.7;
            release();
            await stopped;
            flushAutomergeStorageWrites();
            expect(stopSettled).toBe(true);
            const [clip] = recordedClips();
            if (!clip) {
                throw new Error('Stop lost the punched capture');
            }
            expect(clip.startBeat).toBe(route === 'punch' ? 8 : 4.9);
            const origin =
                secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, 60) -
                ((clip.audioOffsetBeats ?? 0) * 60) / 60;
            expect(origin).toBeCloseTo(4.9, 10);
            expect(audioBufferCache.get(clip.audioBufferId!)).toBe(hardware.buffer);
            const second = lane().takes.find((take) => take.sourceOffsetBeats === 2);
            expect(second).toBeDefined();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selectedPass = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => fragment.regionStartBeat === 8
            );
            expect(selectedPass).toBeDefined();
            const selectedSourceSeconds = ((selectedPass!.audioOffsetBeats ?? 0) * 60) / 60;
            expect(second!.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(second!.passAnchorSeconds).toBeCloseTo(3.1, 10);
            expect(selectedSourceSeconds).toBeCloseTo(1.1, 10);
            const frame = Math.round(selectedSourceSeconds * hardware.sampleRate);
            expect(frame).toBe(52800);
            expect(hardware.buffer!.getChannelData(0)[frame]).toBe(52800);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            const committedClip = structuredClone(clip);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            expect(takeLaneStore.value?.lanes).toEqual([]);
            expectProjectProjection();
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: second!.id, startBeat: 8, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const replayed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (fragment) => fragment.regionStartBeat === 8
            );
            expect(replayed!.audioOffsetBeats).toBeCloseTo(1.1, 10);
            expect(replayed!.audioBufferId).toBe(selectedPass!.audioBufferId);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );

    it('retains the owned browser out through an adopted mid-take tempo epoch', async () => {
        hardware.latencySeconds = 0;
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const original = schedulerSession.automaticPunch?.read();
        if (original?.status !== 'bounded') {
            throw new Error('Missing original browser punch ending');
        }
        await advanceUntil(() => hardware.now >= 51.5);
        const epoch = { beat: playheadClockRef.beat, contextSeconds: playheadClockRef.audioTimeSeconds };
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
        const soundedOut = epoch.contextSeconds + (14 - epoch.beat);
        expect(soundedOut).toBeGreaterThan(original.ending.contextSeconds);
        await advanceUntil(() => hardware.now >= original.ending.contextSeconds);
        expect(hardware.flushes).toBe(0);
        expect(transportStore.value?.isRecording).toBe(true);
        await advanceUntil(() => hardware.flushes === 1);
        await recordingLifecycle.waitForCommits();
        const lastRequired = Math.round(soundedOut * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastRequired]).toBe(lastRequired);
        expect(recordedClips()[0]!.endBeat).toBe(14);
        expectProjectProjection();
    });

    it.each(['tempo', 'future tempo', 'loop only'] as const)(
        'keeps the native owned occurrence through %s adoption',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
            await executeAppAction(
                { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 10;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const original = schedulerSession.automaticPunch?.read();
            if (original?.status !== 'bounded') {
                throw new Error('Missing native admitted out');
            }
            await advanceUntil(() => hardware.now >= 51.5);
            let soundedOut = original.ending.contextSeconds;
            if (route === 'loop only') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 12 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => (now < 52 ? 10 + (now - 51) * 2 : 8 + (((now - 52) * 2) % 4));
            } else {
                const adopted = route === 'future tempo' ? 51.75 : hardware.now;
                const adoptedBeat = 10 + (adopted - 51) * 2;
                hardware.nativeCursorBeat = (now) =>
                    now < adopted ? 10 + (now - 51) * 2 : adoptedBeat + now - adopted;
                hardware.nativePresentationLead = route === 'future tempo' ? 0.25 : 0;
                await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
                soundedOut = adopted + 14 - adoptedBeat;
            }
            await tick();
            if (route === 'future tempo' || route === 'loop only') {
                const bound = schedulerSession.automaticPunch?.read();
                expect(bound?.status === 'bounded' && bound.ending.contextSeconds).toBeCloseTo(
                    original.ending.contextSeconds,
                    10
                );
            }
            await advanceUntil(() => hardware.flushes === 1);
            await recordingLifecycle.waitForCommits();
            const lastRequired = Math.round(soundedOut * hardware.sampleRate) - hardware.zeroFrame - 1;
            expect(hardware.buffer!.getChannelData(0)[lastRequired]).toBe(lastRequired);
            expect(hardware.buffer!.length).toBeLessThan(
                Math.round((soundedOut + TICK_SECONDS * 2) * hardware.sampleRate) - hardware.zeroFrame
            );
            expect(recordedClips()[0]!.muted).toBe(false);
            expectProjectProjection();
        }
    );

    it.each([0, 0.1])('waits for native audible out and the input frontier with latency %s', async (latency) => {
        hardware.now = 51;
        hardware.latencySeconds = latency;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.53 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const bound = schedulerSession.automaticPunch?.read();
        if (bound?.status !== 'bounded') {
            throw new Error('Native punch did not admit a dated ending');
        }
        hardware.nativeAudibleNow = hardware.now;
        await advanceUntil(() => hardware.now > bound.ending.contextSeconds + 0.05);
        expect(transportStore.value?.isRecording).toBe(true);
        expect(hardware.flushes).toBe(0);
        hardware.captureEndSeconds = bound.ending.contextSeconds + latency - 0.01;
        hardware.nativeAudibleNow = bound.ending.contextSeconds;
        await tick();
        expect(transportStore.value?.isRecording).toBe(true);
        expect(hardware.flushes).toBe(0);
        hardware.captureEndSeconds = bound.ending.contextSeconds + latency;
        await tick();
        await recordingLifecycle.waitForCommits();
        expect(transportStore.value?.isRecording).toBe(false);
        expect(hardware.flushes).toBe(1);
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBeCloseTo(11.53, 10);
        expect(clip.muted).toBe(false);
        const lastFrame = Math.round(hardware.captureEndSeconds * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const playback = hardware.sourceStarts[0]!;
        expect(playback.sourceSeconds + playback.durationSeconds).toBeCloseTo(hardware.buffer!.duration, 10);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });

    it('automatically recovers full muted native PCM after a proven owned history gap', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const clipId = activeRecordingRef.current[0]!;
        // The producer counter proves an unobserved wrap across a new admission.
        // Its missing occurrence cannot be repaired by a later forward snapshot.
        hardware.nativeWraps += 1;
        hardware.nativeAdmissionSerial += 1;
        await tick();
        await advanceUntil(() => transportStore.value?.isRecording === false);
        await recordingLifecycle.waitForCommits();
        expect(hardware.flushes).toBe(1);
        const clip = recordedClips()[0]!;
        expect(clip).toMatchObject({ id: clipId, startBeat: 0, muted: true, audioOffsetBeats: 0 });
        const media = audioBufferCache.get(clip.audioBufferId!)!;
        expect(media).toBe(hardware.buffer);
        expect(media.length).toBeGreaterThan(0);
        expect(media.getChannelData(0)[0]).toBe(0);
        expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
        expect(lane().takes).toHaveLength(1);
        expect(lane().takes[0]).not.toHaveProperty('passSourceEndSeconds');
        expect(notifyUser).toHaveBeenCalledWith(
            'Audio kept as a muted recording. Align it before playback, then save your project.',
            'warning'
        );
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toEqual([]);
        await redo();
        expect(recordedClips()).toEqual([clip]);
        expectProjectProjection();
    });

    it.each(['manual', 'punch'] as const)(
        '%s Stop retains full muted PCM after forecast-only native projection stays pending',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeCursorBeat = (now) => 8 + (now - 51) * 2;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
            playheadClockRef.beat = 8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 8;
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 11 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            startPlayheadScheduler();
            if (route === 'manual') {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            } else {
                await advanceUntil(() => hardware.starts === 1);
            }
            const clipId = activeRecordingRef.current[0]!;
            hardware.forwardAuthorized = false;
            await tick();
            if (route === 'punch') {
                await advanceUntil(() => hardware.now >= 52);
                expect(transportStore.value?.isRecording).toBe(true);
                expect(hardware.flushes).toBe(0);
            } else {
                hardware.now = 51.25;
            }
            await stopPlayback();
            const clip = recordedClips()[0]!;
            expect(clip).toMatchObject({ id: clipId, startBeat: 0, muted: true, audioOffsetBeats: 0 });
            const media = audioBufferCache.get(clip.audioBufferId!)!;
            expect(media).toBe(hardware.buffer);
            expect(media.length).toBeGreaterThan(0);
            expect(media.getChannelData(0)[0]).toBe(0);
            expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
            expect(lane().takes).toHaveLength(1);
            expect(lane().takes[0]).not.toHaveProperty('passSourceEndSeconds');
            expect(notifyUser).toHaveBeenCalledWith(
                'Audio kept as a muted recording. Align it before playback, then save your project.',
                'warning'
            );
            expect(undoHistoryStore.value!.past).toHaveLength(1);
            expectProjectProjection();
        }
    );

    it.each([0, 0.1])(
        'keeps pre-loop PCM with frozen latency %s when first native date follows the first wrap',
        async (latency) => {
            hardware.now = 50;
            hardware.latencySeconds = latency;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.nativeCursorBeat = (now) => (now < 52.5 ? 7 + (now - 50) * 2 : 8 + (((now - 52.5) * 2) % 4));
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 7 });
            playheadClockRef.beat = 7;
            playheadClockRef.audioTimeSeconds = 50;
            playheadPositionRef.current = 7;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const originalClipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            hardware.latencySeconds = 0.7;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 52.75);
            hardware.nativeTimingUnavailable = false;
            await tick();
            hardware.now = 53;
            await stopPlayback();
            const clip = recordedClips()[0];
            expect(hardware.zeroFrame).toBe(2400000);
            const firstFrame = 12000 + Math.round(latency * 48000);
            const lastFrame = 17999 + Math.round(latency * 48000);
            expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(firstFrame);
            expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(7.5, 7.75, 7.5, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            expect(hardware.sourceStarts).toHaveLength(1);
            const source = hardware.sourceStarts[0]!;
            expect(Math.round(source.sourceSeconds * 48000)).toBe(firstFrame);
            // A scheduling window admits the whole remaining source, rather than
            // stopping it at the look-ahead end. Read the requested audible span.
            const requestedSeconds = (7.75 - 7.5) / 2;
            expect(source.durationSeconds).toBeGreaterThanOrEqual(requestedSeconds);
            expect(Math.round((source.sourceSeconds + requestedSeconds) * 48000) - 1).toBe(lastFrame);
            expect(
                hardware.buffer!.getChannelData(0)[Math.round((source.sourceSeconds + requestedSeconds) * 48000) - 1]
            ).toBe(lastFrame);
            expect(clip!.id).toBe(originalClipId);
            expect(clip!.startBeat).toBeCloseTo(7 - latency * 2, 10);
            expect(clip!.audioOffsetBeats ?? 0).toBe(0);
            expect(lane().takes).toHaveLength(2);
            expect(lane().takes.map((take) => take.id)).toContain(originalTakeId);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(2);
            const passes = [...lane().takes].sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes[0]!.passDepthSeconds).toBeCloseTo(0.5 + latency, 10);
            expect(passes[0]!.passSourceEndSeconds).toBeCloseTo(2.5 + latency, 10);
            expect(passes[1]!.id).toBe(originalTakeId);
            expect(passes[1]!.passDepthSeconds).toBeCloseTo(2.5 + latency, 10);
            expect(passes[1]!.passSourceEndSeconds).toBeCloseTo(3, 10);
            expectProjectProjection();
        }
    );

    it.each([
        { label: 'without preparation advance', advanceSeconds: 0, expectedDepthSeconds: 0.2 },
        { label: 'with preparation advance', advanceSeconds: 0.25, expectedDepthSeconds: 0.45 },
    ])('aligns comped first loop pass recorded from stop $label', async ({ advanceSeconds, expectedDepthSeconds }) => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
        const ready = Promise.withResolvers<void>();
        hardware.midiPreparationGate = ready.promise;
        toggleRecording();
        try {
            await vi.waitFor(() => expect(hardware.midiPreparationCalls).toBe(1), { interval: 1 });
            hardware.now += advanceSeconds;
            ready.resolve();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await vi.waitFor(() => expect(playheadClockRef.audioTimeSeconds).toBeGreaterThan(50), { interval: 1 });
        } finally {
            ready.resolve();
            hardware.midiPreparationGate = null;
        }
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50 + advanceSeconds + 0.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(10);
        expect(first.passAnchorSeconds).toBeCloseTo(expectedDepthSeconds, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const uncompedSource = hardware.sourceStarts[0]!;
        const uncompedFrame = Math.round(uncompedSource.sourceSeconds * hardware.sampleRate);
        const uncompedSample = hardware.buffer!.getChannelData(0)[uncompedFrame];
        expect(uncompedSource.sourceSeconds).toBeCloseTo(expectedDepthSeconds, 10);

        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const compedSource = hardware.sourceStarts[0]!;
        const compedFrame = Math.round(compedSource.sourceSeconds * hardware.sampleRate);
        expect(compedSource.sourceSeconds).toBeCloseTo(uncompedSource.sourceSeconds, 10);
        expect(hardware.buffer!.getChannelData(0)[compedFrame]).toBe(uncompedSample);
        expectProjectProjection();
    });

    it('aligns comped first loop pass punched in from stop inside the loop', async () => {
        transportStore.set({
            ...transportStore.value!,
            playheadPosition: 10,
            punchInEnabled: true,
            punchInBeat: 8,
            punchOutBeat: 13,
        });
        await startPlayback();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(10);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(10);
        expect(first.passAnchorSeconds).toBeCloseTo(0.2, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const uncompedSource = hardware.sourceStarts[0]!;
        const uncompedFrame = Math.round(uncompedSource.sourceSeconds * hardware.sampleRate);
        const uncompedSample = hardware.buffer!.getChannelData(0)[uncompedFrame];
        expect(uncompedSource.sourceSeconds).toBeCloseTo(0.2, 10);

        await executeAppAction(
            {
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: first.id, startBeat: 10, endBeat: 12 },
            },
            { skipUndo: true }
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(10, 11, 10, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const compedSource = hardware.sourceStarts[0]!;
        const compedFrame = Math.round(compedSource.sourceSeconds * hardware.sampleRate);
        expect(compedSource.sourceSeconds).toBeCloseTo(uncompedSource.sourceSeconds, 10);
        expect(hardware.buffer!.getChannelData(0)[compedFrame]).toBe(uncompedSample);
        expectProjectProjection();
    });

    it('dates the first loop pass at loopStart when recording from stop before the loop', async () => {
        transportStore.set({ ...transportStore.value!, playheadPosition: 6 });
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        expect(playheadClockRef.beat).toBe(6);
        expect(playheadClockRef.audioTimeSeconds).toBeCloseTo(50.1, 10);
        await advanceUntil(() => playheadWrapCountRef.current >= 1 && playheadClockRef.beat >= 9);
        await stopPlayback();
        await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
        await recordingLifecycle.waitForCommits();

        const passes = lane()
            .takes.filter((take) => take.sourceOffsetBeats !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        const first = passes[0]!;
        const second = passes[1]!;
        expect(first.startBeat).toBe(8);
        expect(first.passAnchorSeconds).toBeCloseTo(1.2, 10);
        expect(first.passDepthSeconds).toBeCloseTo(first.passAnchorSeconds!, 10);
        expect(first.passSourceEndSeconds).toBeCloseTo(second.passDepthSeconds!, 10);
        expectProjectProjection();
    });

    it('stages a joined audio recording pass when a follow-action jump supersedes a sounded pending seam', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);

        const recordStartBeat = playheadClockRef.beat;
        expect(recordStartBeat).toBeCloseTo(11.82, 10);
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        hardware.followJump = 10;
        hardware.now = 51.15;
        await tick(0.01);
        hardware.followJump = null;
        hardware.now = 51.35;
        await stopPlayback();

        const firstPass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(firstPass).toBeDefined();
        expect(firstPass.startBeat).toBeCloseTo(recordStartBeat, 10);
        expect(firstPass.endBeat).toBeCloseTo(12, 10);
        const offsets = lane()
            .takes.map((take) => take.sourceOffsetBeats)
            .sort((left, right) => (left ?? 0) - (right ?? 0));
        expect(offsets).toHaveLength(3);
        expect(offsets[0]).toBeCloseTo(0, 10);
        expect(offsets[1]).toBeCloseTo(12 - recordStartBeat, 10);
        expect(offsets[2]).toBeCloseTo(12 - recordStartBeat + 0.12, 10);
        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(8, 10);
        const mediaOrigin = clip.startBeat - (clip.audioOffsetBeats ?? 0);
        expect(mediaOrigin).toBeCloseTo(recordStartBeat - hardware.latencySeconds * 2, 10);
        expectProjectProjection();
    });

    it('stages a joined audio recording pass on its old loop bounds when a loop edit lands after a sounded pending seam', async () => {
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        startPlayheadScheduler();
        await tick(0.01);
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);

        const recordStartBeat = playheadClockRef.beat;
        expect(recordStartBeat).toBeCloseTo(11.82, 10);
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        hardware.now = 51.15;
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 14, endBeat: 18 } }, { skipUndo: true });
        await tick(0.01);
        hardware.now = 51.35;
        await stopPlayback();

        const firstPass = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
        expect(firstPass).toBeDefined();
        expect(firstPass.startBeat).toBeCloseTo(recordStartBeat, 10);
        expect(firstPass.endBeat).toBeCloseTo(12, 10);
        expectProjectProjection();
    });
});
