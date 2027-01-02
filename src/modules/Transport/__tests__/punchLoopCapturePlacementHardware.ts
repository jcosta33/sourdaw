// Specs import this module first for side effects so these hoisted mocks register before their other imports.
import { vi } from 'vitest';

import { activeRecordingRef, trackStore } from '#/modules/Arrangement/stores';
import { type startAudioRecording } from '#/modules/AudioEngine/useCases';

import { playheadClockRef } from '../stores/playheadClockRef';
import { tempoMapStore } from '../stores/tempoMapStore';
import { transportStore } from '../stores/transportStore';
import { captureNativeRecordingContext } from '../useCases/transportControls/captureNativeRecordingContext';

type RecordingResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];
export type InputCapture = {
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
        getMixLatencySeconds: () => hardware.trackLatency,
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
                    return undefined;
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
                return undefined;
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
vi.mock('../useCases/transportControls/startNativeSessionAtBeat', () => ({
    startNativeSessionAtBeat: () => {
        hardware.rollStarts++;
        return hardware.rollGate ?? Promise.resolve();
    },
}));
vi.mock('../useCases/transportControls/startPlayback', async (original) => {
    const real = await original<typeof import('../useCases/transportControls/startPlayback')>();
    return {
        startPlayback: async (...args: Parameters<typeof real.startPlayback>) => {
            await real.startPlayback(...args);
            hardware.now += hardware.rollContinuationAdvance;
        },
    };
});
vi.mock('../useCases/scheduling/prepareInitialMidiWindow', async (original) => {
    const real = await original<typeof import('../useCases/scheduling/prepareInitialMidiWindow')>();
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
vi.mock('../useCases/scheduling/scheduleMidiNotes', async (original) => ({
    ...(await original<typeof import('../useCases/scheduling/scheduleMidiNotes')>()),
    scheduleMidiNotes: () => Promise.resolve(),
}));
vi.mock('../useCases/scheduling/scheduleAudioClips', () => ({ scheduleAudioClips: vi.fn() }));
vi.mock('../useCases/scheduling/scheduleMetronome', () => ({ scheduleMetronome: vi.fn() }));
vi.mock('../useCases/scheduling/applyAutomation/applyAutomation', () => ({ applyAutomation: () => new Set() }));
vi.mock('../useCases/scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));
vi.mock('../useCases/transportControls/panicYeastRuntime', () => ({ panicYeastRuntime: () => Promise.resolve() }));
vi.mock('../useCases/ensureTrackStrips', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [], hostedEffectActivations: [] })),
}));
vi.mock('../useCases/evaluateFollowActions', () => ({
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

export { hardware };
