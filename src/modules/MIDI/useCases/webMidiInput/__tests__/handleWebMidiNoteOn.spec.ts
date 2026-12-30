import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import * as synthVoices from '#/modules/Synth/useCases';
import {
    defaultTransportState,
    playheadClockRef,
    setGestureClockSource,
    transportStore,
} from '#/modules/Transport/stores';
import { dbToGain } from '#/utils/audioLevelLaw';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { type RealtimeMidiInput } from '../../../repositories/webMidi/realtimeMidiProcessorState';

const monitored_port = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('../prepareMonitoredSynthVoice', () => ({ prepareMonitoredSynthVoice: monitored_port.prepare }));

const target_track_id = vi.hoisted<{ value: string | null }>(() => ({ value: 'track-1' }));
const mpe_enabled = vi.hoisted(() => ({ value: false }));
const ensure_track_strip = vi.hoisted(() => vi.fn());
const get_track_strip = vi.hoisted(() => vi.fn());
const audio_clock = vi.hoisted(() => ({ currentTime: 2, sampleRate: 48000, baseLatency: 0, outputLatency: 0 }));
const start_faust_note = vi.hoisted(() => vi.fn<(...args: unknown[]) => () => void>());
const apply_note_expression = vi.hoisted(() => vi.fn());
const schedule_device_key_on = vi.hoisted(() => vi.fn());
const schedule_device_key_off = vi.hoisted(() => vi.fn());
/** An engine a case fills in after import, to prove the hot path reads it per call. */
const engine_swap = vi.hoisted(() => ({ replacement: null as null | Record<string, unknown> }));
/** Stand-in for the PluginHost Faust registry: which device types are Faust instruments. */
const faust_instrument_types = vi.hoisted(() => ({ value: new Set<string>() }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getRecordingMidiAdmission: () => undefined,
    retireRecordingMidiAdmission: () => undefined,
    takeOwnsRecordingRoot: () => true,
}));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        getRecordingMidiAdmission: () => undefined,
        retireRecordingMidiAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
    },
}));

type TestMidiEvent = {
    timeSamples: number;
    noteInstanceId?: string;
    durationSamples?: number;
    kind:
        | { type: 'noteOn'; channel: number; note: number; velocity: number }
        | { type: 'noteOff'; channel: number; note: number };
};

type CrumbsNoteOnCall = (
    note: number,
    velocity: number,
    sampleFrame?: number,
    options?: { channel?: number; voiceId?: number }
) => void;

type ToasterNoteOnCall = (
    pad: number,
    velocity: number,
    midiNote?: number,
    sampleFrameOrOptions?: number | { sampleFrame?: number; channel?: number; voiceId?: number }
) => void;

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => mpe_enabled.value,
}));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    const engine_double = {
        context: audio_clock,
        ensureTrackStrip: ensure_track_strip,
        getTrackStrip: get_track_strip,
        scheduleDeviceKeyOn: schedule_device_key_on,
        scheduleDeviceKeyOff: schedule_device_key_off,
    };
    return {
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        applyNoteExpression: apply_note_expression,
        builtinSynthVoice: { read: () => synthVoices },
        AudioEngineToken: engine_double,
        readAudioEngine: () => engine_swap.replacement ?? engine_double,
        getCompensationDelay: () => 0,
        getDefaultBendRangeSemitones: () => 48,
        getFactoryDrumKitByIndex: () => null,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: async () => true,
        releaseNativeLiveHolds: async () => undefined,
        discardNativeLiveHoldReleases: async () => undefined,
        sendNativeLiveMidiControl: async () => true,
        sendNativeLiveMidiNote: async () => true,
        takesCarriedNativeNotes: (type: string) => type === 'fermenter',
        startFaustNote: start_faust_note,
        // The note-input answers are the real ones: which instrument takes a key is the subject here.
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    registerFaustDSP: vi.fn(),
    isFaustInstrumentModule: (moduleId: string) => faust_instrument_types.value.has(moduleId),
}));

// The composition root's registrar loads every device barrel, and those read
// the AudioEngine barrel this spec mocks whole, so the one port the note-on
// route reads is filled here with the calibration the root composes: the
// played Grand Boule's own store.
const { applyVelocityCurve, createDefaultGrandBouleState, createGrandBouleStore } =
    await import('#/modules/GrandBoule/stores');
const { velocityCalibration } = await import('../velocityCalibration');
velocityCalibration.configure({
    calibratedVelocity: (deviceId, velocity) => {
        const calibration = createGrandBouleStore(deviceId).value?.midiCalibration;
        return calibration ? applyVelocityCurve(velocity, calibration) : null;
    },
});
const { getSynthParamsFromDevices, scheduleNote } = await import('#/modules/Synth/useCases');
const { handleWebMidiNoteOn } = await import('../handleWebMidiNoteOn');
const { handleWebMidiNoteOff } = await import('../handleWebMidiNoteOff');
const { handleWebMidiPitchBend } = await import('../handleWebMidiPitchBend');
const { handleWebMidiChannelPressure } = await import('../handleWebMidiChannelPressure');
const { handleWebMidiCC } = await import('../handleWebMidiCC');
const { activeNotes, channelToNote } = await import('../../../repositories/webMidi/state');
const { admitPitchBend } = await import('../../../repositories/webMidi/admitPitchBend');
const { memberExpressionState } = await import('../../../repositories/webMidi/memberExpressionState');
const { channelPitchBendState } = await import('../../../repositories/webMidi/channelPitchBendState');
const { ingestChannelControlChange } = await import('../../../repositories/webMidi/ingestChannelControlChange');
const { releaseAllActiveNotes } = await import('../../../repositories/webMidi/releaseAllActiveNotes');
const { pendingYeastRelease } = await import('../../../repositories/webMidi/pendingYeastRelease');
const { releaseCapturedYeastVoices } = await import('../../../repositories/webMidi/releaseCapturedYeastVoices');
const { resetChannelControllerState } = await import('../../../repositories/webMidi/resetChannelControllerState');
const { resetLiveInputDispatchFrameFloor } = await import('../../../services/liveInputDispatchFrameFloor');

type HandleWebMidiNoteOnDependencies = Parameters<typeof handleWebMidiNoteOn._factory>[0];

function make_dependencies(overrides: Partial<HandleWebMidiNoteOnDependencies> = {}): HandleWebMidiNoteOnDependencies {
    return {
        getTrackStoreState: () => ({
            tracks: [{ id: 'track-1', devices: [] }],
            selectedTrackId: 'track-1',
        }),
        getTransportStoreValue: () => ({ isRecording: false }),
        playheadPositionRef: { current: 0 },
        stepRecordNoteOn: () => {},
        processRealtimeMidiInput: async () => [],
        getSynthParamsForTrack: () => ({ detune: 0, release: 0.3 }),
        scheduleNote: () => null,
        scheduleKitNote: () => null,
        getDrumKitByIndex: () => null,
        getDrumKitDefByIndex: () => null,
        scheduleDrumKitNote: () => {},
        eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
        handleWebMidiNoteOff: async () => {},
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiNote: async () => true,
        takesCarriedNativeNotes: (type: string) => type === 'fermenter',
        ...overrides,
    };
}

type FakeDetuneParam = {
    value: number;
    /** The value the param ends up at once its scheduled automation has played out. */
    settled: number;
    setValueAtTime: (value: number) => void;
    setTargetAtTime: (value: number) => void;
    linearRampToValueAtTime: () => void;
    exponentialRampToValueAtTime: () => void;
};

function makeFakeDetuneParam(): FakeDetuneParam {
    const param: FakeDetuneParam = {
        settled: 0,
        setValueAtTime: (value) => {
            param.settled = value;
        },
        setTargetAtTime: (value) => {
            param.settled = value;
        },
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
        get value() {
            return param.settled;
        },
        set value(value: number) {
            param.settled = value;
        },
    };
    return param;
}

/** An audio context whose oscillators record where their detune settles, in creation order. */
function makeOscillatorRecordingContext() {
    const oscillators: Array<{ detune: FakeDetuneParam }> = [];
    const node = () => ({ connect: (destination: unknown) => destination, disconnect: () => {} });
    const ctx = {
        sampleRate: 48_000,
        currentTime: 0,
        createGain: () => ({ ...node(), gain: makeFakeDetuneParam() }),
        createBiquadFilter: () => ({
            ...node(),
            frequency: makeFakeDetuneParam(),
            Q: makeFakeDetuneParam(),
        }),
        createOscillator: () => {
            const oscillator = {
                ...node(),
                frequency: makeFakeDetuneParam(),
                detune: makeFakeDetuneParam(),
                start: () => {},
                stop: () => {},
            };
            oscillators.push(oscillator);
            return oscillator;
        },
    } as unknown as BaseAudioContext;
    return { ctx, oscillators };
}

/**
 * Frame a live note lands on with the harness clock at 2 s / 48 kHz and no
 * event timestamp: the arrival frame plus the one-render-quantum scheduling
 * budget `resolveInputDispatchFrame` applies (audit MD-1).
 */
const LIVE_DISPATCH_FRAME = 96_128;
describe('handleWebMidiNoteOn', () => {
    beforeEach(() => {
        monitored_port.prepare.mockReset();
        monitored_port.prepare.mockReturnValue(null);
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => null,
        });
        resetLiveInputDispatchFrameFloor();
        activeNotes.clear();
        channelToNote.clear();
        ensure_track_strip.mockReset();
        get_track_strip.mockReset();
        start_faust_note.mockReset();
        apply_note_expression.mockReset();
        channelPitchBendState.clear();
        resetChannelControllerState();
        target_track_id.value = 'track-1';
        mpe_enabled.value = false;
        faust_instrument_types.value = new Set();
        audio_clock.currentTime = 2;
        engine_swap.replacement = null;
    });

    it('reads the engine at call time, so an engine filled after import receives the note', async () => {
        const fermenter_note_on = vi.fn<(note: number, velocity: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'ferm-1', type: 'fermenter' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        engine_swap.replacement = {
            context: { currentTime: 7, sampleRate: 48000, baseLatency: 0, outputLatency: 0 },
            ensureTrackStrip: () => ({
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'fermenter',
                        deviceId: 'ferm-1',
                        fermenterControls: { ready: true, noteOn: fermenter_note_on },
                    },
                ],
            }),
            getTrackStrip: () => undefined,
        };

        await fn(0, 64, 95);

        // Seven seconds at 48 kHz plus the one-render-quantum scheduling budget: the clock of the engine
        // filled after import, not the harness default engine that answers while `replacement` is null.
        expect(fermenter_note_on).toHaveBeenCalledWith(64, 95, 336_128, 0);
    });

    it('captures a wrapped native beat at direct note-on before its first await', async () => {
        const previous = transportStore.value;
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: true, playheadPosition: 7.95 });
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => 0.12,
        });
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        try {
            const fn = handleWebMidiNoteOn._factory(make_dependencies({ playheadPositionRef: { current: 7.95 } }));
            await fn(1, 60, 100);
            expect(activeNotes.get(createWebMidiNoteKey(1, 60))?.startBeat).toBe(0.12);
        } finally {
            transportStore.set(previous);
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => null,
            });
        }
    });

    it.each(['fermenter', 'grand-boule', 'levain'] as const)(
        'releases a Yeast-transformed %s note-off through the control that voiced it after strip reorder',
        async (deviceType) => {
            const originalOff = vi.fn();
            const replacementOff = vi.fn();
            const eventBusEmit = vi.fn(async () => {});
            const controls = (noteOff: ReturnType<typeof vi.fn>, noteOn: (...args: unknown[]) => void) => ({
                noteOff,
                noteOn,
            });
            const strip = {
                gainNode: {},
                deviceNodes: [] as Array<{
                    deviceId: string;
                    type: string;
                    fermenterControls: ReturnType<typeof controls>;
                    grandBouleControls: ReturnType<typeof controls>;
                    levainControls: ReturnType<typeof controls>;
                }>,
            };
            const replacement = {
                deviceId: 'replacement',
                type: deviceType,
                fermenterControls: controls(replacementOff, () => {}),
                grandBouleControls: controls(replacementOff, () => {}),
                levainControls: controls(replacementOff, () => {}),
            };
            const original = {
                deviceId: 'original',
                type: deviceType,
                fermenterControls: controls(originalOff, () => {
                    strip.deviceNodes.unshift(replacement);
                }),
                grandBouleControls: controls(originalOff, () => {
                    strip.deviceNodes.unshift(replacement);
                }),
                levainControls: controls(originalOff, () => {
                    strip.deviceNodes.unshift(replacement);
                }),
            };
            strip.deviceNodes.push(original);
            ensure_track_strip.mockReturnValue(strip);
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'track-1',
                                devices: [
                                    { id: 'yeast-1', type: 'yeast' },
                                    { id: 'original', type: deviceType },
                                ],
                            },
                        ],
                        selectedTrackId: 'track-1',
                    }),
                    processRealtimeMidiInput: async (): Promise<TestMidiEvent[]> => [
                        { timeSamples: 96_000, kind: { type: 'noteOn', channel: 1, note: 67, velocity: 100 } },
                        { timeSamples: 96_100, kind: { type: 'noteOff', channel: 1, note: 67 } },
                    ],
                    eventBus: { emit: eventBusEmit, on: () => () => {} },
                })
            );

            await fn(1, 60, 100);
            if (deviceType === 'grand-boule') {
                expect(originalOff).toHaveBeenCalledWith(67, 96_100, undefined, 1);
            } else {
                expect(originalOff).toHaveBeenCalledWith(67, 96_100, 1);
            }
            expect(replacementOff).not.toHaveBeenCalled();
            if (deviceType === 'grand-boule') {
                expect(eventBusEmit).toHaveBeenCalledWith(
                    'midi.noteOff',
                    expect.objectContaining({ deviceId: 'original', midiNote: 67 })
                );
            }
        }
    );

    it('should emit Yeast-routed Grand Boule note-on events with the device id', async () => {
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const grand_boule_note_on = vi.fn<(note: number, velocity: number, sampleFrame?: number) => void>();
        const grand_boule_note_off = vi.fn<(note: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async (): Promise<TestMidiEvent[]> => [
                    { timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
                    { timeSamples: 96_480, kind: { type: 'noteOff', channel: 0, note: 67 } },
                ],
                eventBus: {
                    emit: (type: string, payload: Record<string, unknown>) => {
                        emitted.push({ type, payload });
                        return Promise.resolve();
                    },
                    on: () => () => {},
                },
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { noteOn: grand_boule_note_on, noteOff: grand_boule_note_off },
                },
            ],
        });

        await fn(0, 60, 100);

        // The member channel is stamped on the voice so per-note expression
        // can address this note rather than the pitch (audit MD-2).
        expect(grand_boule_note_on).toHaveBeenCalledWith(67, 100 / 127, 96_240, 0);
        expect(grand_boule_note_off).toHaveBeenCalledWith(67, 96_480, undefined, 0);
        expect(emitted).toContainEqual({
            type: 'midi.noteOn',
            payload: { deviceId: 'gb-1', midiNote: 67, velocity: 100 / 127 },
        });
    });

    it('calibrates each transformed Grand Boule attack while preserving the raw key and release', async () => {
        const store = createGrandBouleStore('gb-yeast-calibrated');
        const initial = createDefaultGrandBouleState();
        store.set({ ...initial, midiCalibration: { ...initial.midiCalibration, velocityCurveExponent: 2 } });

        const noteOn = vi.fn();
        const noteOff = vi.fn();
        const processInput = vi.fn(async (input: RealtimeMidiInput): Promise<TestMidiEvent[]> => {
            if (input.isNoteOn) {
                return [{ timeSamples: 96_240, kind: { type: 'noteOn', channel: 3, note: 67, velocity: 64 } }];
            }
            return [
                { timeSamples: 96_480, kind: { type: 'noteOff', channel: 3, note: 67 } },
                { timeSamples: 96_500, kind: { type: 'noteOn', channel: 3, note: 69, velocity: 32 } },
                { timeSamples: 96_600, kind: { type: 'noteOff', channel: 3, note: 69 } },
            ];
        });
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const eventBus = {
            emit: (type: string, payload: Record<string, unknown>) => {
                emitted.push({ type, payload });
                return Promise.resolve();
            },
            on: () => () => {},
        };
        const getTrackStoreState = () => ({
            tracks: [
                {
                    id: 'track-1',
                    devices: [
                        { id: 'yeast-1', type: 'yeast' },
                        { id: 'gb-yeast-calibrated', type: 'grand-boule' },
                    ],
                },
            ],
            selectedTrackId: 'track-1',
        });
        const noteOffHandler = handleWebMidiNoteOff._factory({
            ...make_dependencies({ getTrackStoreState, processRealtimeMidiInput: processInput }),
            getCompensationDelay: () => 0,
            stepRecordNoteOff: () => {},
            eventBus,
        });
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState,
                processRealtimeMidiInput: processInput,
                handleWebMidiNoteOff: noteOffHandler,
                eventBus,
            })
        );
        const strip = {
            gainNode: {},
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-yeast-calibrated',
                    grandBouleControls: { ready: true, noteOn, noteOff },
                },
            ],
        };
        ensure_track_strip.mockReturnValue(strip);
        get_track_strip.mockReturnValue(strip);

        await fn(3, 60, 100);

        expect(processInput).toHaveBeenCalledWith(expect.objectContaining({ velocity: 100, channel: 3 }));
        expect(noteOn).toHaveBeenNthCalledWith(1, 67, (64 / 127) ** 2, 96_240, 3);
        expect(emitted).toContainEqual({
            type: 'midi.noteOn',
            payload: { deviceId: 'gb-yeast-calibrated', midiNote: 67, velocity: (64 / 127) ** 2 },
        });
        await noteOffHandler(3, 60, 45 / 127);
        expect(processInput).toHaveBeenLastCalledWith(expect.objectContaining({ isNoteOn: false, velocity: 0 }));
        expect(noteOn).toHaveBeenNthCalledWith(2, 69, (32 / 127) ** 2, 96_500, 3);
        expect(emitted).toContainEqual({
            type: 'midi.noteOn',
            payload: { deviceId: 'gb-yeast-calibrated', midiNote: 69, velocity: (32 / 127) ** 2 },
        });
        expect(noteOff).toHaveBeenCalledWith(67, 96_480, 45 / 127, 3);
        expect(noteOff).toHaveBeenCalledWith(69, 96_600, 45 / 127, 3);
    });

    it('should await the Yeast runtime before routing transformed note-ons', async () => {
        const grand_boule_note_on = vi.fn<(note: number, velocity: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: vi.fn(async () => [
                    { timeSamples: 96_240, kind: { type: 'noteOn' as const, channel: 0, note: 67, velocity: 100 } },
                ]),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: { noteOn: grand_boule_note_on } },
            ],
        });

        await fn(0, 60, 100);

        expect(grand_boule_note_on).toHaveBeenCalledWith(67, 100 / 127, 96_240, 0);
    });

    it('reuses the note-on identity for the paired Yeast note-off', async () => {
        const getTrackStoreState = () => ({
            tracks: [{ id: 'track-1', armed: false, devices: [{ id: 'yeast-1', type: 'yeast' }], clips: [] }],
            selectedTrackId: 'track-1',
        });
        const processRealtimeMidiInput = vi.fn(async () => []);
        const noteOff = handleWebMidiNoteOff._factory({
            getCompensationDelay: () => 0,
            getTrackStoreState,
            getTransportStoreValue: () => ({ isRecording: false }),
            playheadPositionRef: { current: 0 },
            createMidiNote: () => ({ id: 'unused', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }),
            appendRecordedMidiNote: () => {},
            bufferRecordedMidiNote: () => {},
            getSynthParamsForTrack: () => ({ release: 0.3 }),
            processRealtimeMidiInput,
            stepRecordNoteOff: () => {},
            eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
        });
        const noteOn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState,
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput,
                handleWebMidiNoteOff: noteOff,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        get_track_strip.mockReturnValue({ deviceNodes: [] });

        await noteOn(2, 60, 100);

        const noteInstanceId = activeNotes.get(createWebMidiNoteKey(2, 60))?.noteInstanceId;
        expect(noteInstanceId).toMatch(/^track-1:2:60:96000:\d+$/);
        expect(processRealtimeMidiInput).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ isNoteOn: true, noteInstanceId })
        );

        await noteOff(2, 60);

        expect(processRealtimeMidiInput).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ isNoteOn: false, noteInstanceId })
        );
    });

    // The instance-keyed guard in the drained stream: a note-off whose
    // instance id resolves nowhere in the shared registry — a repeat, or an
    // unknown identity — must stop there, not fall through to the source-pitch
    // step release the batch's own captured voice holds at that pitch.
    it('keeps the captured step voice when a drained instance-keyed note-off resolves nowhere', async () => {
        const fermenter_note_on =
            vi.fn<(note: number, velocity: number, sampleFrame?: number, channel?: number) => void>();
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'ferm-1', type: 'fermenter' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async (): Promise<TestMidiEvent[]> => [
                    // The source pitch's step voice: a generated note-on
                    // without an instance id captures into the note's own
                    // release map.
                    { timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
                    // A stale or unknown generated identity: the registry
                    // holds no such voice on this route.
                    {
                        timeSamples: 96_480,
                        noteInstanceId: 'arp-1:ghost:1',
                        kind: { type: 'noteOff', channel: 0, note: 67 },
                    },
                ],
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'ferm-1',
                    fermenterControls: { noteOn: fermenter_note_on, noteOff: fermenter_note_off },
                },
            ],
        });

        await fn(0, 60, 100);

        expect(fermenter_note_on).toHaveBeenCalledWith(67, 100, 96_240, 0);
        // The unresolved instance note-off is consumed by the guard; the step
        // voice captured above survives it.
        expect(fermenter_note_off).not.toHaveBeenCalled();
    });

    it('dispatches a missed Yeast deadline at the current AudioContext frame', async () => {
        const grand_boule_note_on = vi.fn<(note: number, velocity: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async () => [
                    { timeSamples: 95_000, kind: { type: 'noteOn' as const, channel: 0, note: 67, velocity: 100 } },
                ],
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: { noteOn: grand_boule_note_on } },
            ],
        });

        await fn(0, 60, 100);

        expect(grand_boule_note_on).toHaveBeenCalledWith(67, 100 / 127, 96_000, 0);
    });

    it('releases an existing same-channel pitch before retriggering it', async () => {
        const key = createWebMidiNoteKey(1, 60);
        activeNotes.set(key, {
            channel: 1,
            note: 60,
            trackId: 'track-old',
            instrumentTrackId: 'track-old',
            startTime: 1,
            startBeat: 0,
        });
        const release = vi.fn(async (channel: number, note: number) => {
            activeNotes.delete(createWebMidiNoteKey(channel, note));
        });
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                handleWebMidiNoteOff: release,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        // Pin the wall clock to the event's own stamp so the arrival maths
        // resolves to "just now" regardless of how long this process has run.
        const performance_now = vi.spyOn(performance, 'now').mockReturnValue(4242);
        await fn(1, 60, 100, 4242);

        expect(release).toHaveBeenCalledTimes(1);
        // The implicit release inherits the retriggering event's own arrival
        // time, so the note it cuts is not stretched by handler lag either.
        expect(release).toHaveBeenCalledWith(1, 60, 0, 4242);
        expect(activeNotes.get(key)).toEqual(expect.objectContaining({ trackId: 'track-1', startTime: 2 }));
        performance_now.mockRestore();
    });

    it('retains same-pitch notes on separate channels and originating tracks', async () => {
        const release = vi.fn(async () => {});
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        { id: 'track-1', devices: [] },
                        { id: 'track-2', devices: [] },
                    ],
                    selectedTrackId: target_track_id.value,
                }),
                handleWebMidiNoteOff: release,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(1, 60, 100);
        target_track_id.value = 'track-2';
        await fn(2, 60, 100);

        expect(activeNotes.size).toBe(2);
        expect(activeNotes.get(createWebMidiNoteKey(1, 60))?.trackId).toBe('track-1');
        expect(activeNotes.get(createWebMidiNoteKey(2, 60))?.trackId).toBe('track-2');
        expect(release).not.toHaveBeenCalled();
    });

    it('releases the prior note before reusing an MPE member channel for another pitch', async () => {
        mpe_enabled.value = true;
        const release = vi.fn(async (channel: number, note: number) => {
            activeNotes.delete(createWebMidiNoteKey(channel, note));
        });
        const fn = handleWebMidiNoteOn._factory(make_dependencies({ handleWebMidiNoteOff: release }));
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(3, 60, 100);
        await fn(3, 62, 100);

        expect(release).toHaveBeenCalledWith(3, 60, 0, undefined);
        expect(activeNotes.has(createWebMidiNoteKey(3, 60))).toBe(false);
        expect(activeNotes.get(createWebMidiNoteKey(3, 62))?.note).toBe(62);
        expect(channelToNote.get(3)).toBe(createWebMidiNoteKey(3, 62));
    });

    it('removes the registered note when Yeast realtime processing rejects', async () => {
        mpe_enabled.value = true;
        const error = new Error('yeast worklet failed');
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'yeast-1', type: 'yeast' }] }],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async () => {
                    throw error;
                },
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await expect(fn(1, 60, 100)).rejects.toBe(error);

        expect(activeNotes.has(createWebMidiNoteKey(1, 60))).toBe(false);
        expect(channelToNote.has(1)).toBe(false);
    });

    it('does not voice a worker result after the input was reset', async () => {
        let finishWorker!: (events: TestMidiEvent[]) => void;
        const worker = new Promise<TestMidiEvent[]>((resolve) => {
            finishWorker = resolve;
        });
        const voiced = vi.fn();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: () => worker,
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [{ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: { noteOn: voiced } }],
        });
        const pending = fn(1, 60, 100);
        expect(activeNotes.has(createWebMidiNoteKey(1, 60))).toBe(true);

        resetChannelControllerState();
        activeNotes.clear();
        channelToNote.clear();
        finishWorker([{ timeSamples: 96_240, kind: { type: 'noteOn', channel: 1, note: 60, velocity: 100 } }]);
        await pending;

        expect(voiced).not.toHaveBeenCalled();
        expect(activeNotes.has(createWebMidiNoteKey(1, 60))).toBe(false);
    });

    it('does not erase a fresh same-key note when the retired worker rejects', async () => {
        let rejectWorker!: (error: Error) => void;
        const worker = new Promise<TestMidiEvent[]>((_resolve, reject) => {
            rejectWorker = reject;
        });
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'yeast-1', type: 'yeast' }] }],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: () => worker,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        const pending = fn(1, 60, 100);
        const key = createWebMidiNoteKey(1, 60);
        resetChannelControllerState();
        const fresh = {
            startTime: 3,
            startBeat: 1,
            channel: 1,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
        };
        activeNotes.set(key, fresh);
        channelToNote.set(1, key);
        rejectWorker(new Error('retired worker'));
        await expect(pending).rejects.toThrow('retired worker');
        expect(activeNotes.get(key)).toBe(fresh);
        expect(channelToNote.get(1)).toBe(key);
    });

    it('routes a Fermenter note-on to the device and records its id for later release', async () => {
        const fermenter_note_on = vi.fn<(note: number, velocity: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'ferm-1', type: 'fermenter' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'ferm-1',
                    fermenterControls: { ready: true, noteOn: fermenter_note_on },
                },
            ],
        });

        await fn(0, 64, 95);

        expect(fermenter_note_on).toHaveBeenCalledWith(64, 95, LIVE_DISPATCH_FRAME, 0);
        expect(activeNotes.get(createWebMidiNoteKey(0, 64))?.fermenterDeviceId).toBe('ferm-1');
    });

    it('maps a Toaster note to pad 0 with a fixed 60 pitch when no child pad is resolved', async () => {
        // With no resolved child pad, the toaster maps by MIDI note: pad = note - 36, and
        // notes in the second octave (note 60..75) wrap back to pads 0..15. The pitched
        // sample is fixed at 60.
        const toaster_note_on = vi.fn<ToasterNoteOnCall>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'toast-1', type: 'toaster' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [{ type: 'toaster', deviceId: 'toast-1', toasterControls: { noteOn: toaster_note_on } }],
        });

        // note 60 -> pad = 60 - 36 = 24, in [24,39] so pad -= 24 -> 0, pitchNote 60.
        await fn(0, 60, 100);

        expect(toaster_note_on).toHaveBeenCalledWith(0, 100, 60, {
            sampleFrame: LIVE_DISPATCH_FRAME,
            channel: 0,
            voiceId: expect.any(Number),
        });
        expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.toasterRoute).toEqual({ deviceId: 'toast-1', pad: 0 });
    });

    it('maps a low Toaster note (36) to pad 0 in the first octave', async () => {
        const toaster_note_on = vi.fn<ToasterNoteOnCall>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'toast-1', type: 'toaster' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [{ type: 'toaster', deviceId: 'toast-1', toasterControls: { noteOn: toaster_note_on } }],
        });

        // note 36 -> pad = 0 (first octave), not in [24,39], pitchNote 60.
        await fn(0, 36, 100);

        expect(toaster_note_on).toHaveBeenCalledWith(0, 100, 60, {
            sampleFrame: LIVE_DISPATCH_FRAME,
            channel: 0,
            voiceId: expect.any(Number),
        });
    });

    it('routes a Grand Boule note-on applying the velocity curve from calibration', async () => {
        const grand_boule_note_on =
            vi.fn<(note: number, velocity: number, sampleFrame?: number, channel?: number) => void>();
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
                    selectedTrackId: 'track-1',
                }),
                eventBus: {
                    emit: (type: string, payload: Record<string, unknown>) => {
                        emitted.push({ type, payload });
                        return Promise.resolve();
                    },
                    on: () => () => {},
                },
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { ready: true, noteOn: grand_boule_note_on },
                },
            ],
        });

        await fn(0, 60, 100);

        // Without a calibration store the velocity falls back to velocity/127.
        expect(grand_boule_note_on).toHaveBeenCalledWith(60, 100 / 127, LIVE_DISPATCH_FRAME, 0);
        expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.grandBouleDeviceId).toBe('gb-1');
        expect(emitted).toContainEqual({
            type: 'midi.noteOn',
            payload: { deviceId: 'gb-1', midiNote: 60, velocity: 100 / 127 },
        });
    });

    it('routes a Levain note-on to the device controls', async () => {
        const levain_note_on = vi.fn<(note: number, velocity: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                { type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, noteOn: levain_note_on } },
            ],
        });

        await fn(0, 72, 88);

        expect(levain_note_on).toHaveBeenCalledWith(72, 88, LIVE_DISPATCH_FRAME, 0);
        expect(activeNotes.get(createWebMidiNoteKey(0, 72))?.levainDeviceId).toBe('lev-1');
    });

    describe('starting under the channel bend', () => {
        /** Receive a bend as the input route does: admitted as the channel's wheel, then handled. */
        function bendWheel(channel: number, lsb: number, msb: number): void {
            admitPitchBend(channel, lsb, msb);
            handleWebMidiPitchBend(channel, lsb, msb);
        }

        /** Hold the wheel at +4096 (a quarter of full scale up) on a channel through the live pitch-bend route. */
        function holdWheelUp(channel: number): void {
            bendWheel(channel, 0, 96);
        }

        function declareBendRange(channel: number, semitones: number): void {
            ingestChannelControlChange({ channel, cc: 101, value: 0 });
            ingestChannelControlChange({ channel, cc: 100, value: 0 });
            ingestChannelControlChange({ channel, cc: 6, value: semitones });
            ingestChannelControlChange({ channel, cc: 38, value: 0 });
        }

        type ExpressionDevice = 'fermenter' | 'grand-boule' | 'levain';

        function stripWithNoteOn(deviceType: ExpressionDevice, noteOn: ReturnType<typeof vi.fn>) {
            const controlsKey = {
                fermenter: 'fermenterControls',
                'grand-boule': 'grandBouleControls',
                levain: 'levainControls',
            }[deviceType];
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [{ type: deviceType, deviceId: 'dev-1', [controlsKey]: { ready: true, noteOn } }],
            });
            return handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [{ id: 'track-1', devices: [{ id: 'dev-1', type: deviceType }] }],
                        selectedTrackId: 'track-1',
                    }),
                })
            );
        }

        it.each(['fermenter', 'grand-boule', 'levain'] as const)(
            'starts a %s note struck while its channel wheel is held at that bend, after the note-on',
            async (deviceType) => {
                const note_on = vi.fn();
                const fn = stripWithNoteOn(deviceType, note_on);
                holdWheelUp(1);

                await fn(1, 64, 90);

                expect(apply_note_expression).toHaveBeenCalledTimes(1);
                expect(apply_note_expression).toHaveBeenCalledWith({
                    trackId: 'track-1',
                    note: 64,
                    channel: 1,
                    expression: { pitchBend: 4096, pressure: undefined, slide: undefined },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
                expect(note_on.mock.invocationCallOrder[0]).toBeLessThan(
                    apply_note_expression.mock.invocationCallOrder.at(-1) ?? 0
                );
            }
        );

        it('starts the note at the range the channel declared through RPN 0', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());
            declareBendRange(1, 12);
            holdWheelUp(1);

            await fn(1, 64, 90);

            expect(apply_note_expression).toHaveBeenCalledWith(expect.objectContaining({ bendRangeSemitones: 12 }));
        });

        it('leaves a note struck on another channel unbent while one channel holds the wheel', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(1);

            await fn(2, 64, 90);

            expect(apply_note_expression).not.toHaveBeenCalled();
        });

        it('posts no start bend while the wheel was never moved', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());

            await fn(1, 64, 90);

            expect(apply_note_expression).not.toHaveBeenCalled();
        });

        it('posts no start bend once the wheel returned to centre', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(1);
            bendWheel(1, 0, 64);
            apply_note_expression.mockClear();

            await fn(1, 64, 90);

            expect(apply_note_expression).not.toHaveBeenCalled();
        });

        it('starts a note under the wheels captured at its admission, not the wheel it finds when it runs', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(1);

            await fn(1, 64, 90, undefined, { channel: 0, master: 0 });
            expect(apply_note_expression).not.toHaveBeenCalled();

            await fn(2, 64, 90, undefined, { channel: 2048, master: 0 });
            expect(apply_note_expression).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ channel: 2, expression: expect.objectContaining({ pitchBend: 2048 }) })
            );
        });

        it('starts an MPE member note under the zone master wheel captured at its admission', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(0);

            await fn(3, 64, 90, undefined, { channel: 0, master: -1024 });

            expect(apply_note_expression).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ channel: 3, expression: expect.objectContaining({ pitchBend: -1024 }) })
            );
        });

        it('starts the built-in synth oscillator detuned by the held wheel on top of its own detune', async () => {
            const set_value_at_time = vi.fn();
            const schedule_note = vi.fn((..._args: unknown[]) => ({
                _env: { gain: {} },
                detune: { setValueAtTime: set_value_at_time },
            }));
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getSynthParamsForTrack: () => ({ detune: 5, release: 0.3 }),
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            holdWheelUp(1);

            await fn(1, 60, 100);

            // +4096 of 8192 at the default ±2 semitones is +100 cents, set at the
            // note's own start instant; the scheduled params stay unbent.
            expect(set_value_at_time).toHaveBeenCalledExactlyOnceWith(105, LIVE_DISPATCH_FRAME / 48_000);
            expect(schedule_note.mock.calls[0]?.[6]).toEqual({ detune: 5, release: 0.3 });
        });

        it('leaves the built-in synth detune untouched while the wheel is centred', async () => {
            const set_value_at_time = vi.fn();
            const schedule_note = vi.fn((..._args: unknown[]) => ({
                _env: { gain: {} },
                detune: { setValueAtTime: set_value_at_time },
            }));
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getSynthParamsForTrack: () => ({ detune: 5, release: 0.3 }),
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

            await fn(1, 60, 100);

            expect(set_value_at_time).not.toHaveBeenCalled();
            expect(schedule_note.mock.calls[0]?.[6]).toEqual({ detune: 5, release: 0.3 });
        });

        it('leaves no oscillator of a two-oscillator note bent once the wheel it was struck under is centred', async () => {
            const { ctx, oscillators } = makeOscillatorRecordingContext();
            const twoOscillatorParams = { ...getSynthParamsFromDevices([]), osc2Mix: 0.5, osc2Detune: 7 };
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getSynthParamsForTrack: () => twoOscillatorParams,
                    scheduleNote: (...[, ...args]: Parameters<typeof scheduleNote>) => scheduleNote(ctx, ...args),
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            holdWheelUp(1);

            await fn(1, 60, 100);
            expect(oscillators).toHaveLength(2);
            expect(oscillators[0]?.detune.settled).toBe(100);
            bendWheel(1, 0, 64);

            // Every oscillator is back at its own unbent detune: the second one
            // is not left holding a bend a live bend cannot move.
            expect(oscillators.map((oscillator) => oscillator.detune.settled)).toEqual([0, 7]);
        });

        it('starts a note at the wheel a channel last held, including a bend that arrived while MPE was on', async () => {
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(2);
            mpe_enabled.value = true;
            bendWheel(2, 0, 64);
            mpe_enabled.value = false;
            apply_note_expression.mockClear();

            await fn(2, 64, 90);

            expect(apply_note_expression).not.toHaveBeenCalled();
        });

        it('starts an MPE member note under the zone master wheel', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            holdWheelUp(0);
            memberExpressionState.set(3, { pressure: 80, slide: 30 });
            apply_note_expression.mockClear();

            try {
                await fn(3, 64, 90);
            } finally {
                memberExpressionState.clear();
            }

            // The master's wheel is read at the master's range (the ±2 default
            // here), not the member default of ±48 the mocked surface reports,
            // and the member's own pressure and slide stand beside it.
            expect(apply_note_expression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pitchBend: 4096, pressure: 80, slide: 30 },
                bendRangeSemitones: 2,
                sampleFrame: LIVE_DISPATCH_FRAME,
            });
        });

        function makeCcHandler() {
            return handleWebMidiCC._factory({
                ...make_dependencies(),
                getMidiLearnState: () => ({
                    mappingsSchemaVersion: 1,
                    mappings: [],
                    isLearning: false,
                    learningTarget: null,
                }),
                completeMidiLearn: () => {},
                applyMidiMappings: () => {},
                panicLiveNotes: () => {},
                releaseNativeLiveHolds: async () => undefined,
                sendNativeLiveMidiControl: async () => true,
                getCompensationDelay: () => 0,
                bufferRecordedMidiCC: () => {},
                bufferRecordedMidiPitchBend: () => {},
                sendNativeLiveMidiChannel: async () => true,
            });
        }

        it('leaves an MPE member note carrying its own bend to that bend', async () => {
            mpe_enabled.value = true;
            const note_on = vi.fn();
            const fn = stripWithNoteOn('levain', note_on);
            holdWheelUp(0);
            bendWheel(3, 0, 100);
            apply_note_expression.mockClear();

            try {
                await fn(3, 64, 90);
            } finally {
                memberExpressionState.clear();
            }

            expect(apply_note_expression).toHaveBeenCalledTimes(1);
            expect(apply_note_expression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pitchBend: 4608, pressure: undefined, slide: undefined },
                bendRangeSemitones: 48,
                sampleFrame: LIVE_DISPATCH_FRAME,
            });
            expect(note_on.mock.invocationCallOrder[0]).toBeLessThan(
                apply_note_expression.mock.invocationCallOrder.at(-1) ?? 0
            );
        });

        it.each(['fermenter', 'grand-boule', 'levain'] as const)(
            'posts an MPE member note’s opening bend, pressure, and slide on %s after note-on when the master wheel is centred',
            async (deviceType) => {
                mpe_enabled.value = true;
                const note_on = vi.fn();
                const fn = stripWithNoteOn(deviceType, note_on);
                declareBendRange(3, 24);
                memberExpressionState.set(3, { pressure: 80, slide: 30 });
                bendWheel(3, 0, 100);
                apply_note_expression.mockClear();

                try {
                    await fn(3, 64, 90);
                } finally {
                    memberExpressionState.clear();
                }

                expect(apply_note_expression).toHaveBeenCalledTimes(1);
                expect(apply_note_expression).toHaveBeenCalledWith({
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: 4608, pressure: 80, slide: 30 },
                    bendRangeSemitones: 24,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
                expect(note_on.mock.invocationCallOrder[0]).toBeLessThan(
                    apply_note_expression.mock.invocationCallOrder.at(-1) ?? 0
                );
            }
        );

        it('posts opening pressure and slide on an MPE member note when both member and master wheels are centred', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            memberExpressionState.set(3, { pressure: 80, slide: 30 });

            try {
                await fn(3, 64, 90);
            } finally {
                memberExpressionState.clear();
            }

            expect(apply_note_expression).toHaveBeenCalledTimes(1);
            expect(apply_note_expression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pitchBend: undefined, pressure: 80, slide: 30 },
                sampleFrame: LIVE_DISPATCH_FRAME,
            });
        });

        it('starts the built-in synth oscillator detuned by an MPE member note’s own opening bend', async () => {
            mpe_enabled.value = true;
            const set_value_at_time = vi.fn();
            const schedule_note = vi.fn((..._args: unknown[]) => ({
                _env: { gain: {} },
                detune: { setValueAtTime: set_value_at_time },
            }));
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getSynthParamsForTrack: () => ({ detune: 5, release: 0.3 }),
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            declareBendRange(3, 12);
            bendWheel(3, 0, 96);

            try {
                await fn(3, 60, 100);
            } finally {
                memberExpressionState.clear();
            }

            expect(set_value_at_time).toHaveBeenCalledExactlyOnceWith(605, LIVE_DISPATCH_FRAME / 48_000);
        });

        it('preserves a master-wheel bend across subsequent member pressure and slide without recording it on the note', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            const cc = makeCcHandler();
            holdWheelUp(0);

            try {
                await fn(3, 64, 90);
                apply_note_expression.mockClear();

                handleWebMidiChannelPressure(3, 96);
                cc(3, 74, 52);
            } finally {
                memberExpressionState.clear();
            }

            expect(apply_note_expression).toHaveBeenNthCalledWith(1, {
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pitchBend: 4096, pressure: 96, slide: undefined },
                bendRangeSemitones: 2,
                sampleFrame: LIVE_DISPATCH_FRAME,
            });
            expect(apply_note_expression).toHaveBeenNthCalledWith(2, {
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pitchBend: 4096, pressure: 96, slide: 52 },
                bendRangeSemitones: 2,
                sampleFrame: LIVE_DISPATCH_FRAME,
            });
            expect(activeNotes.get(createWebMidiNoteKey(3, 64))?.pitchBend).toBeUndefined();
        });

        it('tracks whichever bend (master wheel vs member bend) is currently sounding across later pressure and slide', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            const cc = makeCcHandler();
            bendWheel(3, 0, 100);

            try {
                await fn(3, 64, 90);

                bendWheel(0, 0, 32);
                apply_note_expression.mockClear();

                handleWebMidiChannelPressure(3, 96);
                cc(3, 74, 52);

                expect(apply_note_expression).toHaveBeenNthCalledWith(1, {
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: -4096, pressure: 96, slide: undefined },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
                expect(apply_note_expression).toHaveBeenNthCalledWith(2, {
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: -4096, pressure: 96, slide: 52 },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });

                bendWheel(3, 0, 80);
                apply_note_expression.mockClear();

                handleWebMidiChannelPressure(3, 110);

                expect(apply_note_expression).toHaveBeenCalledExactlyOnceWith({
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: 2048, pressure: 110, slide: 52 },
                    bendRangeSemitones: 48,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
            } finally {
                memberExpressionState.clear();
            }
        });

        it('falls back to the zone master wheel when a member channel previously centered its own bend', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            const cc = makeCcHandler();
            bendWheel(3, 0, 96);
            bendWheel(3, 0, 64);
            holdWheelUp(0);
            apply_note_expression.mockClear();

            try {
                await fn(3, 64, 90);

                expect(apply_note_expression).toHaveBeenCalledExactlyOnceWith({
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: 4096, pressure: undefined, slide: undefined },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
                const noteData = activeNotes.get(createWebMidiNoteKey(3, 64));
                expect(noteData?.pitchBend).toBeUndefined();
                expect(noteData?.pitchBendRangeSemitones).toBeUndefined();

                apply_note_expression.mockClear();
                handleWebMidiChannelPressure(3, 96);
                cc(3, 74, 52);

                expect(apply_note_expression).toHaveBeenNthCalledWith(1, {
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: 4096, pressure: 96, slide: undefined },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
                expect(apply_note_expression).toHaveBeenNthCalledWith(2, {
                    trackId: 'track-1',
                    note: 64,
                    channel: 3,
                    expression: { pitchBend: 4096, pressure: 96, slide: 52 },
                    bendRangeSemitones: 2,
                    sampleFrame: LIVE_DISPATCH_FRAME,
                });
            } finally {
                memberExpressionState.clear();
            }
        });

        it('treats a centered pre-note-on member bend as unbent when the master wheel is also centered', async () => {
            mpe_enabled.value = true;
            const fn = stripWithNoteOn('levain', vi.fn());
            bendWheel(3, 0, 96);
            bendWheel(3, 0, 64);
            apply_note_expression.mockClear();

            try {
                await fn(3, 64, 90);

                expect(apply_note_expression).not.toHaveBeenCalled();
                const noteData = activeNotes.get(createWebMidiNoteKey(3, 64));
                expect(noteData?.pitchBend).toBeUndefined();
                expect(noteData?.pitchBendRangeSemitones).toBeUndefined();
            } finally {
                memberExpressionState.clear();
            }
        });
    });

    it('starts a monitored voice at the compensated beat while preserving recording placement', async () => {
        const previous = transportStore.value;
        const previousClock = {
            beat: playheadClockRef.beat,
            audioTimeSeconds: playheadClockRef.audioTimeSeconds,
            generation: playheadClockRef.generation,
            pendingLoopSeam: playheadClockRef.pendingLoopSeam,
            hold: playheadClockRef.hold,
        };
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 4 });
        playheadClockRef.beat = 4;
        playheadClockRef.audioTimeSeconds = 1.9;
        playheadClockRef.hold = null;
        playheadClockRef.pendingLoopSeam = null;
        const stored = getSynthParamsFromDevices([]);
        const source = { detune: { setValueAtTime: vi.fn() } };
        const retire = vi.fn();
        const setPitchBend = vi.fn();
        const start = vi.fn((_beat: number, _note: unknown, _cents?: number) => ({ source, retire, setPitchBend }));
        monitored_port.prepare.mockReturnValue(start);
        const schedule = vi.fn((..._args: Parameters<typeof scheduleNote>) => null);
        const destination = {};
        ensure_track_strip.mockReturnValue({ gainNode: destination, deviceNodes: [] });
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'syn-1', type: 'builtin-synth' }] }],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => transportStore.value,
                getCompensationDelay: () => 0.05,
                getSynthParamsForTrack: () => stored,
                scheduleNote: schedule,
            })
        );
        try {
            await fn(
                0,
                60,
                100,
                { audioTime: 2, recordingBeat: 7.5, recordingPassIndex: 0 },
                { channel: 4096, master: 0 }
            );
            expect(monitored_port.prepare).toHaveBeenCalledExactlyOnceWith('track-1', 'syn-1');
            expect(start).toHaveBeenCalledOnce();
            expect(start.mock.calls[0]![0]).toBeCloseTo(4.105354, 5);
            expect(start.mock.calls[0]![1]).toEqual({
                ctx: audio_clock,
                destination,
                pitch: 60,
                startTime: 96128 / 48000,
                duration: 60,
                velocity: 100,
                params: stored,
            });
            expect(start.mock.calls[0]![2]).toBe(100);
            expect(schedule).not.toHaveBeenCalled();
            expect(source.detune.setValueAtTime).not.toHaveBeenCalled();
            const active = activeNotes.get(createWebMidiNoteKey(0, 60));
            expect(active?.startBeat).toBe(7.5);
            expect(active?.osc).toBe(source);
            expect(active?.monitoredSynthVoice).toEqual({ retire, setPitchBend });

            monitored_port.prepare.mockClear();
            transportStore.set({ ...transportStore.value!, isPlaying: false });
            await fn(0, 61, 100);
            expect(monitored_port.prepare).not.toHaveBeenCalled();
            expect(schedule).toHaveBeenCalledOnce();
            expect(schedule.mock.calls[0]![6]).toBe(stored);

            schedule.mockClear();
            transportStore.set({ ...transportStore.value!, isPlaying: true });
            monitored_port.prepare.mockReturnValue(null);
            await fn(0, 62, 100);
            expect(schedule).toHaveBeenCalledOnce();
            expect(schedule.mock.calls[0]![6]).toBe(stored);

            schedule.mockClear();
            const noLane = vi.fn(() => null);
            monitored_port.prepare.mockReturnValue(noLane);
            await fn(0, 63, 100);
            expect(noLane).toHaveBeenCalledOnce();
            expect(schedule).toHaveBeenCalledOnce();
            expect(schedule.mock.calls[0]![6]).toBe(stored);
        } finally {
            transportStore.set(previous);
            Object.assign(playheadClockRef, previousClock);
        }
    });

    it('schedules a builtin synth note and stores the oscillator for later release', async () => {
        const oscillator = { _env: { gain: {} } };
        const schedule_note = vi.fn(() => oscillator);
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'syn-1', type: 'builtin-synth-foo' }] }],
                    selectedTrackId: 'track-1',
                }),
                scheduleNote: schedule_note,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(0, 60, 100);

        expect(schedule_note).toHaveBeenCalledTimes(1);
        expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.osc).toBe(oscillator);
    });

    it('schedules a builtin drum kit note using the kit definition when available', async () => {
        const schedule_drum_kit_note = vi.fn();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'kit-1', type: 'builtin-drum-kit', parameterValues: { kit: 2, level: -6 } },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                getDrumKitDefByIndex: () => ({ id: 'kit-def-2' }),
                scheduleDrumKitNote: schedule_drum_kit_note,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(0, 36, 110);

        expect(schedule_drum_kit_note).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            { id: 'kit-def-2' },
            36,
            expect.anything(),
            110,
            1,
            dbToGain(-6)
        );
    });

    // Sequenced playback, audition and export resolve the drum device and kit
    // through `resolveDrumKitBy`: every drum device type, `kit` first, then the
    // legacy `kitId`, then index 0. Live input has to pick the same kit.
    it.each([
        { type: 'drum-kit', parameterValues: { kitId: 2 }, kitIndex: 2 },
        { type: 'builtin-drum-kit', parameterValues: { kitId: 3 }, kitIndex: 3 },
        { type: 'builtin-drum-machine-808', parameterValues: { kit: 1, kitId: 3 }, kitIndex: 1 },
        { type: 'builtin-drum-machine-analog', parameterValues: {}, kitIndex: 0 },
    ])(
        'resolves the kit definition of a $type device with $parameterValues as kit $kitIndex',
        async ({ type, parameterValues, kitIndex }) => {
            const schedule_drum_kit_note = vi.fn();
            const get_kit_def = vi.fn((index: number) => ({ id: `kit-def-${index}` }));
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [{ id: 'track-1', devices: [{ id: 'kit-1', type, parameterValues }] }],
                        selectedTrackId: 'track-1',
                    }),
                    getDrumKitDefByIndex: get_kit_def,
                    scheduleDrumKitNote: schedule_drum_kit_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

            await fn(0, 36, 110);

            expect(get_kit_def).toHaveBeenCalledWith(kitIndex);
            expect(schedule_drum_kit_note).toHaveBeenCalledWith(
                expect.anything(),
                expect.anything(),
                { id: `kit-def-${kitIndex}` },
                36,
                expect.anything(),
                110,
                1,
                1
            );
        }
    );

    // A saved kit holding a legacy gain and no level plays at unity: the gain
    // never reached a hit, so honouring it would change the project's mix.
    it('falls back to the factory kit the same device selects when no kit definition covers it', async () => {
        const schedule_kit_note = vi.fn(() => null);
        const get_kit = vi.fn((index: number) => ({ id: `factory-${index}` }));
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [{ id: 'kit-1', type: 'drum-kit', parameterValues: { kitId: 4, gain: 0.8 } }],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                getDrumKitDefByIndex: () => null,
                getDrumKitByIndex: get_kit,
                scheduleKitNote: schedule_kit_note,
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(0, 36, 110);

        expect(get_kit).toHaveBeenCalledWith(4);
        expect(schedule_kit_note).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            { id: 'factory-4' },
            36,
            expect.anything(),
            60,
            110,
            1,
            1
        );
    });

    it('logs a warning and returns early when no target track is selected', async () => {
        target_track_id.value = null;
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const fn = handleWebMidiNoteOn._factory(make_dependencies());
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(0, 60, 100);

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('No target track'));
        // With no target track the note-on is abandoned: it is not registered in activeNotes
        // and no device is engaged.
        expect(activeNotes.has(createWebMidiNoteKey(0, 60))).toBe(false);
        warn.mockRestore();
    });

    it('should space two live notes by their arrival offset, not by handler-run time', async () => {
        const fermenter_note_on = vi.fn<(note: number, velocity: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'f-1', type: 'fermenter' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'f-1',
                    fermenterControls: { ready: true, noteOn: fermenter_note_on, noteOff: vi.fn() },
                },
            ],
        });
        const performance_now = vi.spyOn(performance, 'now');

        // Two notes the player performed 10 ms apart. The second handler runs
        // 1 ms late — ordinary main-thread jitter. Onset spacing has to stay
        // the performed 10 ms, not the 11 ms the event loop happened to take
        // (audit MD-1).
        audio_clock.currentTime = 2;
        performance_now.mockReturnValue(1000);
        await fn(0, 60, 100, 1000);

        audio_clock.currentTime = 2.011;
        performance_now.mockReturnValue(1011);
        await fn(0, 64, 100, 1010);

        const first_frame = fermenter_note_on.mock.calls[0]![2];
        const second_frame = fermenter_note_on.mock.calls[1]![2];
        expect(typeof first_frame).toBe('number');
        expect(typeof second_frame).toBe('number');
        // 10 ms at 48 kHz. Handler-run time would have spaced them 528.
        expect(second_frame! - first_frame!).toBe(480);

        performance_now.mockRestore();
    });

    describe('Faust pro-synth instrument', () => {
        it('routes a hardware note-on/off pair to the Faust instrument and never to the builtin synth', async () => {
            faust_instrument_types.value = new Set(['faust-rhodes']);
            const release = vi.fn();
            start_faust_note.mockReturnValue(release);
            const schedule_note = vi.fn(() => null);
            const getTrackStoreState = () => ({
                tracks: [{ id: 'track-1', devices: [{ id: 'faust-1', type: 'faust-rhodes' }] }],
                selectedTrackId: 'track-1',
            });
            const noteOff = handleWebMidiNoteOff._factory({
                getCompensationDelay: () => 0,
                getTrackStoreState,
                getTransportStoreValue: () => ({ isRecording: false }),
                playheadPositionRef: { current: 0 },
                createMidiNote: () => ({ id: 'unused', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }),
                appendRecordedMidiNote: () => {},
                bufferRecordedMidiNote: () => {},
                getSynthParamsForTrack: () => ({ release: 0.3 }),
                processRealtimeMidiInput: async () => [],
                stepRecordNoteOff: () => {},
                eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
            });
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({ getTrackStoreState, scheduleNote: schedule_note, handleWebMidiNoteOff: noteOff })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            get_track_strip.mockReturnValue({ deviceNodes: [] });

            await fn(0, 64, 100);

            // The live control surface the piano-roll audition drives Faust
            // instruments with: pitch/velocity gate the device on. The channel
            // is not part of that surface — freq/gain/gate address the voice.
            expect(start_faust_note).toHaveBeenCalledWith('track-1', 'faust-1', 64, 100, LIVE_DISPATCH_FRAME / 48_000);
            expect(activeNotes.get(createWebMidiNoteKey(0, 64))?.faustRelease).toBe(release);
            // The timbre oracle: the note must not fall through to the default
            // builtin synth voice.
            expect(schedule_note).not.toHaveBeenCalled();

            await noteOff(0, 64);

            expect(release).toHaveBeenCalledTimes(1);
            expect(activeNotes.has(createWebMidiNoteKey(0, 64))).toBe(false);
        });

        it('plays the Faust instrument added after the track default builtin synth, as playback and export do', async () => {
            faust_instrument_types.value = new Set(['faust-rhodes']);
            const release = vi.fn();
            start_faust_note.mockReturnValue(release);
            const schedule_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'track-1',
                                devices: [
                                    { id: 'syn-1', type: 'builtin-synth-analog' },
                                    { id: 'faust-1', type: 'faust-rhodes' },
                                ],
                            },
                        ],
                        selectedTrackId: 'track-1',
                    }),
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

            await fn(0, 60, 100);

            expect(schedule_note).not.toHaveBeenCalled();
            expect(start_faust_note).toHaveBeenCalledTimes(1);
            expect(start_faust_note.mock.calls[0]?.[1]).toBe('faust-1');
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.osc).toBeUndefined();
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.faustRelease).toBe(release);
        });
    });

    it('voices a drained generated note-off through the voice its note-on captured (#4870)', async () => {
        let drainEvents: ((events: TestMidiEvent[]) => boolean | void) | undefined;
        const grand_boule_note_on = vi.fn<(note: number, velocity: number, sampleFrame?: number) => void>();
        const grand_boule_note_off =
            vi.fn<(note: number, sampleFrame?: number, velocity?: number, channel?: number) => void>();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    return [
                        {
                            timeSamples: 96_240,
                            noteInstanceId: 'arp-1:generated:1',
                            durationSamples: 33_600,
                            kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                        },
                    ];
                },
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { noteOn: grand_boule_note_on, noteOff: grand_boule_note_off },
                },
            ],
        });

        await fn(0, 60, 100);
        expect(grand_boule_note_on).toHaveBeenCalledWith(67, 100 / 127, 96_240, 0);
        expect(drainEvents).toBeTypeOf('function');

        // Later, the idle drain hands back the note-off the arpeggiator queued
        // for a block no transport scheduler will ever process (transport
        // stopped, no active clip).
        drainEvents?.([
            {
                timeSamples: 129_840,
                noteInstanceId: 'arp-1:generated:1',
                kind: { type: 'noteOff', channel: 0, note: 67 },
            },
        ]);

        expect(grand_boule_note_off).toHaveBeenCalledWith(67, 129_840, undefined, 0);
    });

    it('stops voicing drained events after the input was reset (#4870)', async () => {
        let drainEvents: ((events: TestMidiEvent[]) => boolean | void) | undefined;
        const grand_boule_note_off = vi.fn();
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'yeast-1', type: 'yeast' },
                                { id: 'gb-1', type: 'grand-boule' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    return [
                        {
                            timeSamples: 96_240,
                            noteInstanceId: 'arp-1:generated:1',
                            kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                        },
                    ];
                },
            })
        );
        ensure_track_strip.mockReturnValue({
            gainNode: {},
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { noteOn: vi.fn(), noteOff: grand_boule_note_off },
                },
            ],
        });

        await fn(0, 60, 100);
        resetChannelControllerState();

        // A stale pump's batch after the reset voices nothing and cancels the
        // drain that produced it.
        expect(drainEvents?.([{ timeSamples: 129_840, kind: { type: 'noteOff', channel: 0, note: 67 } }])).toBe(false);
        expect(grand_boule_note_off).not.toHaveBeenCalled();
    });

    it('honors a generated note lifetime on the builtin fallback voice instead of 0.5 s (#4870)', async () => {
        const schedule_note = vi.fn(() => null);
        const fn = handleWebMidiNoteOn._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'yeast-1', type: 'yeast' }] }],
                    selectedTrackId: 'track-1',
                }),
                scheduleNote: schedule_note,
                processRealtimeMidiInput: async () => [
                    {
                        timeSamples: 96_240,
                        noteInstanceId: 'arp-1:generated:1',
                        durationSamples: 33_600,
                        kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                    },
                ],
            })
        );
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

        await fn(0, 60, 100);

        // 33600 samples at 48 kHz — the arpeggiator's held lifetime — not the
        // fixed half-second the fallback used to clamp it to.
        expect(schedule_note).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            67,
            96_240 / 48_000,
            33_600 / 48_000,
            100,
            expect.anything()
        );
    });

    describe('native-carried instrument', () => {
        it('calibrates carried Grand Boule velocity while preserving raw input', async () => {
            const store = createGrandBouleStore('native-calibrated');
            const initial = createDefaultGrandBouleState();
            store.set({ ...initial, midiCalibration: { ...initial.midiCalibration, velocityCurveExponent: 2 } });
            const send = vi.fn(async () => true);
            const step = vi.fn();
            const webNote = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [{ id: 'track-1', devices: [{ id: 'native-calibrated', type: 'grand-boule' }] }],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: () => true,
                    takesCarriedNativeNotes: (type: string) => type === 'grand-boule',
                    sendNativeLiveMidiNote: send,
                    stepRecordNoteOn: step,
                })
            );
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'grand-boule',
                        deviceId: 'native-calibrated',
                        grandBouleControls: { ready: true, noteOn: webNote },
                    },
                ],
            });
            mpe_enabled.value = true;

            await fn(3, 60, 64);

            expect(send).toHaveBeenCalledWith({
                trackId: 'track-1',
                deviceId: 'native-calibrated',
                note: 60,
                velocity: 32,
                channel: 3,
                isNoteOn: true,
            });
            expect(activeNotes.get(createWebMidiNoteKey(3, 60))?.velocity).toBe(64);
            expect(step).toHaveBeenCalledWith(60, 64);
            expect(webNote).not.toHaveBeenCalled();

            await fn(3, 61, 1);
            expect(send).toHaveBeenLastCalledWith({
                trackId: 'track-1',
                deviceId: 'native-calibrated',
                note: 61,
                velocity: 0,
                channel: 3,
                isNoteOn: true,
            });

            const release = vi.fn(async () => {});
            const defaultFn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [{ id: 'track-1', devices: [{ id: 'native-default', type: 'grand-boule' }] }],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: () => true,
                    takesCarriedNativeNotes: (type: string) => type === 'grand-boule',
                    sendNativeLiveMidiNote: send,
                    handleWebMidiNoteOff: release,
                })
            );

            await defaultFn(4, 62, 127);
            expect(send).toHaveBeenLastCalledWith({
                trackId: 'track-1',
                deviceId: 'native-default',
                note: 62,
                velocity: 127,
                channel: 4,
                isNoteOn: true,
            });
            const count = send.mock.calls.length;
            await defaultFn(4, 62, 0);
            expect(release).toHaveBeenCalledWith(4, 62, 0, undefined);
            expect(send).toHaveBeenCalledTimes(count);
        });

        it('sends a note-on to a carried hosted instrument instead of voicing it on Web Audio', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const schedule_note = vi.fn(() => null);
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'track-1',
                                devices: [{ id: 'plug-1', type: 'plugin', externalInstanceId: 'inst-1' }],
                            },
                        ],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: (trackId: string, deviceId: string) =>
                        trackId === 'track-1' && deviceId === 'plug-1',
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

            await fn(0, 60, 100);

            expect(send_native_live_midi_note).toHaveBeenCalledTimes(1);
            expect(send_native_live_midi_note).toHaveBeenCalledWith({
                trackId: 'track-1',
                deviceId: 'plug-1',
                note: 60,
                velocity: 100,
                channel: 0,
                isNoteOn: true,
            });
            expect(schedule_note).not.toHaveBeenCalled();
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.nativeDeviceId).toBe('plug-1');
        });

        it('sends a note-on to a carried built-in instrument instead of voicing it on Web Audio', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const fermenter_note_on = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [{ id: 'track-1', devices: [{ id: 'ferm-1', type: 'fermenter' }] }],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: (trackId: string, deviceId: string) =>
                        trackId === 'track-1' && deviceId === 'ferm-1',
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                })
            );
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'fermenter',
                        deviceId: 'ferm-1',
                        fermenterControls: { ready: true, noteOn: fermenter_note_on, noteOff: vi.fn() },
                    },
                ],
            });

            await fn(0, 60, 100);

            expect(send_native_live_midi_note).toHaveBeenCalledTimes(1);
            expect(send_native_live_midi_note).toHaveBeenCalledWith({
                trackId: 'track-1',
                deviceId: 'ferm-1',
                note: 60,
                velocity: 100,
                channel: 0,
                isNoteOn: true,
            });
            expect(fermenter_note_on).not.toHaveBeenCalled();
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.nativeDeviceId).toBe('ferm-1');
        });

        it('voices a hosted instrument on Web Audio while no native session carries it', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const schedule_note = vi.fn(() => null);
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'track-1',
                                devices: [{ id: 'plug-1', type: 'plugin', externalInstanceId: 'inst-1' }],
                            },
                        ],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: () => false,
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                    scheduleNote: schedule_note,
                })
            );
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });

            await fn(0, 60, 100);

            expect(send_native_live_midi_note).not.toHaveBeenCalled();
            expect(schedule_note).toHaveBeenCalledTimes(1);
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.nativeDeviceId).toBeUndefined();
        });

        it('lets the native body take the note ahead of a built-in on the same track', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const fermenter_note_on = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'track-1',
                                devices: [
                                    { id: 'plug-1', type: 'plugin', externalInstanceId: 'inst-1' },
                                    { id: 'ferm-1', type: 'fermenter' },
                                ],
                            },
                        ],
                        selectedTrackId: 'track-1',
                    }),
                    isDeviceCarriedByNativeSession: (trackId: string, deviceId: string) =>
                        trackId === 'track-1' && deviceId === 'plug-1',
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                })
            );
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'fermenter',
                        deviceId: 'ferm-1',
                        fermenterControls: { ready: true, noteOn: fermenter_note_on, noteOff: vi.fn() },
                    },
                ],
            });

            await fn(0, 60, 100);

            expect(send_native_live_midi_note).toHaveBeenCalledTimes(1);
            expect(fermenter_note_on).not.toHaveBeenCalled();
        });

        it('sends the note to the carried parent instrument when a toaster child is the target', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const toaster_note_on = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'parent-1',
                                devices: [
                                    { id: 'toast-1', type: 'toaster' },
                                    { id: 'plug-1', type: 'plugin', externalInstanceId: 'inst-1' },
                                ],
                            },
                            { id: 'child-1', parentId: 'parent-1', devices: [] },
                        ],
                        selectedTrackId: 'child-1',
                    }),
                    isDeviceCarriedByNativeSession: (trackId: string, deviceId: string) =>
                        trackId === 'parent-1' && deviceId === 'plug-1',
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                })
            );
            target_track_id.value = 'child-1';
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'toaster',
                        deviceId: 'toast-1',
                        toasterControls: { noteOn: toaster_note_on, noteOff: vi.fn() },
                    },
                ],
            });

            await fn(0, 60, 100);

            expect(send_native_live_midi_note).toHaveBeenCalledWith({
                trackId: 'parent-1',
                deviceId: 'plug-1',
                note: 60,
                velocity: 100,
                channel: 0,
                isNoteOn: true,
            });
            expect(toaster_note_on).not.toHaveBeenCalled();
        });
    });

    // A key reaches the first instrument in chain order, the one sequenced
    // playback, the export and audition voice, with Yeast in the chain or not.
    describe('the receiving instrument', () => {
        function single_track(devices: Array<Record<string, unknown>>) {
            return () => ({ tracks: [{ id: 'track-1', devices }], selectedTrackId: 'track-1' });
        }

        /** One ready note surface per worklet instrument kind, each with its own spies. */
        function instrument_strip() {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const nodes = {
                levain: { type: 'levain', deviceId: 'lev-1', levainControls: voice() },
                fermenter: { type: 'fermenter', deviceId: 'ferm-1', fermenterControls: voice() },
                grandBoule: { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: voice() },
                crumbs: { type: 'builtin-crumbs', deviceId: 'crumbs-1', crumbsControls: voice() },
            };
            const strip = { gainNode: {}, deviceNodes: Object.values(nodes) };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            return nodes;
        }

        it.each([
            { name: 'levain ahead of a fermenter', second: { id: 'ferm-1', type: 'fermenter' } },
            { name: 'levain ahead of a grand boule', second: { id: 'gb-1', type: 'grand-boule' } },
        ])('plays a $name on the levain', async ({ second }) => {
            const nodes = instrument_strip();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({ getTrackStoreState: single_track([{ id: 'lev-1', type: 'levain' }, second]) })
            );

            await fn(0, 60, 100);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledWith(60, 100, LIVE_DISPATCH_FRAME, 0);
            expect(nodes.fermenter.fermenterControls.noteOn).not.toHaveBeenCalled();
            expect(nodes.grandBoule.grandBouleControls.noteOn).not.toHaveBeenCalled();
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.levainDeviceId).toBe('lev-1');
        });

        it('plays a crumbs ahead of a levain on the crumbs and releases the same voice', async () => {
            const nodes = instrument_strip();
            const getTrackStoreState = single_track([
                { id: 'crumbs-1', type: 'builtin-crumbs' },
                { id: 'lev-1', type: 'levain' },
            ]);
            const noteOff = handleWebMidiNoteOff._factory({
                ...make_dependencies({ getTrackStoreState }),
                getCompensationDelay: () => 0,
                stepRecordNoteOff: () => {},
            });
            const noteOn = handleWebMidiNoteOn._factory(make_dependencies({ getTrackStoreState }));

            await noteOn(0, 60, 100);

            expect(nodes.crumbs.crumbsControls.noteOn).toHaveBeenCalledWith(60, 100, LIVE_DISPATCH_FRAME, {
                channel: 0,
                voiceId: expect.any(Number),
            });
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();

            await noteOff(0, 60);

            expect(nodes.crumbs.crumbsControls.noteOff).toHaveBeenCalledWith(
                60,
                expect.any(Number),
                0,
                expect.any(Number)
            );
            expect(nodes.levain.levainControls.noteOff).not.toHaveBeenCalled();
        });

        it('plays nothing for a bypassed receiving instrument', async () => {
            const nodes = instrument_strip();
            const schedule_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'lev-1', type: 'levain', bypassed: true },
                        { id: 'ferm-1', type: 'fermenter', bypassed: false },
                    ]),
                    scheduleNote: schedule_note,
                })
            );

            await fn(0, 60, 100);

            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
            expect(nodes.fermenter.fermenterControls.noteOn).not.toHaveBeenCalled();
            expect(schedule_note).not.toHaveBeenCalled();
        });

        // A direct key with no Yeast on the chain: the instrument first in chain
        // order takes it, whatever its kind, and the levain behind it never does.
        it('plays a key on a drum kit ahead of a levain on the kit, never on the levain', async () => {
            const nodes = instrument_strip();
            const schedule_drum_kit_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'kit-1', type: 'builtin-drum-machine-808', parameterValues: { kit: 0 } },
                        { id: 'lev-1', type: 'levain' },
                    ]),
                    getDrumKitDefByIndex: (index: number) => ({ id: `kit-def-${index}` }),
                    scheduleDrumKitNote: schedule_drum_kit_note,
                })
            );

            await fn(0, 36, 110);

            expect(schedule_drum_kit_note).toHaveBeenCalledExactlyOnceWith(
                audio_clock,
                {},
                { id: 'kit-def-0' },
                36,
                LIVE_DISPATCH_FRAME / 48_000,
                110,
                1,
                1
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('plays a key on a faust instrument ahead of a levain on the faust instrument, never on the levain', async () => {
            const nodes = instrument_strip();
            faust_instrument_types.value = new Set(['faust-epiano']);
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'faust-1', type: 'faust-epiano' },
                        { id: 'lev-1', type: 'levain' },
                    ]),
                })
            );

            await fn(0, 60, 100);

            expect(start_faust_note).toHaveBeenCalledExactlyOnceWith(
                'track-1',
                'faust-1',
                60,
                100,
                LIVE_DISPATCH_FRAME / 48_000
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('plays a key on a toaster ahead of a levain on the toaster, never on the levain', async () => {
            const nodes = instrument_strip();
            const toaster_note_on = vi.fn();
            ensure_track_strip.mockReturnValue({
                gainNode: {},
                deviceNodes: [
                    ...Object.values(nodes),
                    { type: 'toaster', deviceId: 'toast-1', toasterControls: { noteOn: toaster_note_on } },
                ],
            });
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'toast-1', type: 'toaster' },
                        { id: 'lev-1', type: 'levain' },
                    ]),
                })
            );

            await fn(0, 60, 100);

            expect(toaster_note_on).toHaveBeenCalledExactlyOnceWith(0, 100, 60, {
                sampleFrame: LIVE_DISPATCH_FRAME,
                channel: 0,
                voiceId: expect.any(Number),
            });
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        const generated_note_on = async (): Promise<TestMidiEvent[]> => [
            { timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
        ];

        it('voices Yeast-generated notes on a drum kit ahead of a levain, never on the levain', async () => {
            const nodes = instrument_strip();
            const schedule_drum_kit_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'kit-1', type: 'builtin-drum-kit', parameterValues: { kit: 0, level: -6 } },
                        { id: 'lev-1', type: 'levain' },
                        { id: 'yeast-1', type: 'yeast' },
                    ]),
                    processRealtimeMidiInput: generated_note_on,
                    getDrumKitDefByIndex: (index: number) => ({ id: `kit-def-${index}` }),
                    scheduleDrumKitNote: schedule_drum_kit_note,
                })
            );

            await fn(0, 60, 100);

            expect(schedule_drum_kit_note).toHaveBeenCalledWith(
                audio_clock,
                {},
                { id: 'kit-def-0' },
                67,
                96_240 / 48_000,
                100,
                1,
                dbToGain(-6)
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('voices Yeast-generated notes on a levain ahead of a fermenter, never on the fermenter', async () => {
            const nodes = instrument_strip();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'lev-1', type: 'levain' },
                        { id: 'ferm-1', type: 'fermenter' },
                        { id: 'yeast-1', type: 'yeast' },
                    ]),
                    processRealtimeMidiInput: generated_note_on,
                })
            );

            await fn(0, 60, 100);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledWith(67, 100, 96_240, 0);
            expect(nodes.fermenter.fermenterControls.noteOn).not.toHaveBeenCalled();
        });

        it('keys Yeast-generated notes on a faust instrument ahead of a levain on and off at their frames', async () => {
            faust_instrument_types.value = new Set(['faust-epiano']);
            schedule_device_key_on.mockClear();
            schedule_device_key_off.mockClear();
            const nodes = instrument_strip();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'faust-1', type: 'faust-epiano' },
                        { id: 'lev-1', type: 'levain' },
                        { id: 'yeast-1', type: 'yeast' },
                    ]),
                    processRealtimeMidiInput: async (): Promise<TestMidiEvent[]> => [
                        { timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
                        { timeSamples: 96_480, kind: { type: 'noteOff', channel: 0, note: 67 } },
                    ],
                })
            );

            await fn(0, 60, 100);

            expect(schedule_device_key_on).toHaveBeenCalledWith('track-1', 'faust-1', 67, 100, 96_240 / 48_000);
            expect(schedule_device_key_off).toHaveBeenCalledWith('track-1', 'faust-1', 67, 0, 96_480 / 48_000);
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('voices no Yeast-generated note on a bypassed receiving instrument', async () => {
            const nodes = instrument_strip();
            const schedule_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'lev-1', type: 'levain', bypassed: true },
                        { id: 'ferm-1', type: 'fermenter', bypassed: false },
                        { id: 'yeast-1', type: 'yeast', bypassed: false },
                    ]),
                    processRealtimeMidiInput: generated_note_on,
                    scheduleNote: schedule_note,
                })
            );

            await fn(0, 60, 100);

            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
            expect(nodes.fermenter.fermenterControls.noteOn).not.toHaveBeenCalled();
            expect(schedule_note).not.toHaveBeenCalled();
        });
    });

    // The key-up releases every voice its note-on started from what the note
    // recorded, whatever the chain holds when the key comes up: with the Yeast
    // gone, no rack is left to send the generated voices their note-offs.
    describe('a key-up after the chain lost the Yeast its note-on went through', () => {
        type Instrument = { id: string; type: string };

        /** Strike a key through Yeast, remove Yeast from the chain, then lift the key. */
        async function strike_remove_yeast_and_lift(
            instrument: Instrument,
            generated: (input: RealtimeMidiInput) => TestMidiEvent
        ): Promise<void> {
            let devices: Instrument[] = [{ id: 'y', type: 'yeast' }, instrument];
            const getTrackStoreState = () => ({ tracks: [{ id: 'track-1', devices }], selectedTrackId: 'track-1' });
            const noteOn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState,
                    processRealtimeMidiInput: async (input: RealtimeMidiInput) => [generated(input)],
                })
            );
            const noteOff = handleWebMidiNoteOff._factory({
                ...make_dependencies({ getTrackStoreState }),
                getCompensationDelay: () => 0,
                stepRecordNoteOff: () => {},
            });

            await noteOn(0, 60, 100);
            devices = [instrument];
            await noteOff(0, 60);
        }

        /** A generated note-on carrying the key's own note instance. */
        const generated_from_key =
            (note: number) =>
            (input: RealtimeMidiInput): TestMidiEvent => ({
                timeSamples: 96_240,
                noteInstanceId: input.noteInstanceId,
                kind: { type: 'noteOn', channel: 0, note, velocity: 100 },
            });

        function keyboard_strip() {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const nodes = {
                levain: { type: 'levain', deviceId: 'lev-1', levainControls: voice() },
                crumbs: { type: 'builtin-crumbs', deviceId: 'crumbs-1', crumbsControls: voice() },
                toaster: { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() },
            };
            const strip = { gainNode: {}, deviceNodes: Object.values(nodes) };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            return nodes;
        }

        it('keys a Faust voice off', async () => {
            faust_instrument_types.value = new Set(['faust-epiano']);
            schedule_device_key_on.mockClear();
            schedule_device_key_off.mockClear();
            keyboard_strip();

            await strike_remove_yeast_and_lift({ id: 'f', type: 'faust-epiano' }, generated_from_key(67));

            expect(schedule_device_key_on).toHaveBeenCalledExactlyOnceWith('track-1', 'f', 67, 100, 96_240 / 48_000);
            expect(schedule_device_key_off).toHaveBeenCalledExactlyOnceWith(
                'track-1',
                'f',
                67,
                0,
                96_240 / 48_000
            );
        });

        it('releases a Crumbs voice', async () => {
            const nodes = keyboard_strip();

            await strike_remove_yeast_and_lift({ id: 'crumbs-1', type: 'builtin-crumbs' }, generated_from_key(67));

            const voiceId = nodes.crumbs.crumbsControls.noteOn.mock.calls[0]?.[3]?.voiceId;
            expect(voiceId).toBeTypeOf('number');
            expect(nodes.crumbs.crumbsControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, {
                channel: 0,
                voiceId,
            });
            expect(nodes.crumbs.crumbsControls.noteOff).toHaveBeenCalledExactlyOnceWith(
                67,
                96_240,
                0,
                voiceId
            );
        });

        it('releases a Levain voice', async () => {
            const nodes = keyboard_strip();

            await strike_remove_yeast_and_lift({ id: 'lev-1', type: 'levain' }, generated_from_key(67));

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, 96_240, 0);
        });

        it('releases a Toaster pad', async () => {
            const nodes = keyboard_strip();

            // Note 36 is the low bank's first pad.
            await strike_remove_yeast_and_lift({ id: 'toaster-1', type: 'toaster' }, generated_from_key(36));

            const voiceId = nodes.toaster.toasterControls.noteOn.mock.calls[0]?.[3]?.voiceId;
            expect(voiceId).toBeTypeOf('number');
            expect(nodes.toaster.toasterControls.noteOn).toHaveBeenCalledExactlyOnceWith(0, 100, 60, {
                sampleFrame: 96_240,
                channel: 0,
                voiceId,
            });
            expect(nodes.toaster.toasterControls.noteOff).toHaveBeenCalledExactlyOnceWith(
                0,
                96_240,
                0,
                voiceId
            );
        });

        it('releases a voice Yeast started with no note instance of its own', async () => {
            const nodes = keyboard_strip();

            await strike_remove_yeast_and_lift({ id: 'lev-1', type: 'levain' }, () => ({
                timeSamples: 96_240,
                kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
            }));

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, 96_240, 0);
        });

        /** Note-on and note-off handlers over one mutable chain on `track-1`. */
        function live_chain(
            initial: Instrument[],
            processNoteOn: (input: RealtimeMidiInput) => Promise<TestMidiEvent[]>
        ) {
            const chain = { devices: initial };
            const getTrackStoreState = () => ({
                tracks: [{ id: 'track-1', devices: chain.devices }],
                selectedTrackId: 'track-1',
            });
            const processNoteOff = vi.fn(async (_input: RealtimeMidiInput): Promise<TestMidiEvent[]> => []);
            return {
                chain,
                processNoteOff,
                noteOn: handleWebMidiNoteOn._factory(
                    make_dependencies({ getTrackStoreState, processRealtimeMidiInput: processNoteOn })
                ),
                noteOff: handleWebMidiNoteOff._factory({
                    ...make_dependencies({ getTrackStoreState, processRealtimeMidiInput: processNoteOff }),
                    getCompensationDelay: () => 0,
                    stepRecordNoteOff: () => {},
                }),
            };
        }

        // The idle pump is one per rack route, so the later key's session
        // drains the arpeggiator notes the earlier key's hold produces and
        // records them on itself. Once the Yeast is gone and the earlier key
        // (the last one that went through it) comes up, those voices have no
        // rack left to end them.
        it('releases a voice a later key drained for an earlier one when the last key comes up', async () => {
            const nodes = keyboard_strip();
            const drains = new Map<number, NonNullable<RealtimeMidiInput['onDrainedEvents']>>();
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => {
                    drains.set(input.note, input.onDrainedEvents!);
                    return [];
                }
            );

            await live.noteOn(0, 60, 100);
            await live.noteOn(0, 64, 100);
            drains.get(64)!([
                {
                    timeSamples: 96_240,
                    noteInstanceId: 'arp:generated:7',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ]);
            await live.noteOff(0, 64);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            await live.noteOff(0, 60);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(60, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(60, expect.any(Number), 0);
        });

        it('releases only the lifted key’s voices while another key through the removed Yeast is held', async () => {
            const nodes = keyboard_strip();
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => [
                    {
                        timeSamples: 96_240,
                        noteInstanceId: input.noteInstanceId,
                        kind: { type: 'noteOn', channel: 0, note: input.note + 7, velocity: 100 },
                    },
                ]
            );

            await live.noteOn(0, 60, 100);
            await live.noteOn(0, 64, 100);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            await live.noteOff(0, 60);

            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, expect.any(Number), 0);

            await live.noteOff(0, 64);

            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledTimes(2);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenLastCalledWith(71, expect.any(Number), 0);
        });

        // A direct key struck on a pitch a removed Yeast's voice still holds
        // takes that pitch over: the rack's last key-up ends the voices it left,
        // never the key the musician is holding.
        it('keeps a direct key held on a pitch a removed Yeast’s voice held when the rack’s last key comes up', async () => {
            const nodes = keyboard_strip();
            const drains = new Map<number, NonNullable<RealtimeMidiInput['onDrainedEvents']>>();
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => {
                    drains.set(input.note, input.onDrainedEvents!);
                    return [];
                }
            );
            const generated = (noteInstanceId: string, note: number): TestMidiEvent[] => [
                { timeSamples: 96_240, noteInstanceId, kind: { type: 'noteOn', channel: 0, note, velocity: 100 } },
            ];

            await live.noteOn(0, 60, 100);
            drains.get(60)!(generated('arp:direct-takeover:72', 72));
            await live.noteOn(0, 64, 100);
            drains.get(64)!(generated('arp:direct-takeover:76', 76));
            await live.noteOff(0, 64);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            await live.noteOn(0, 76, 100);
            await live.noteOff(0, 60);

            const { noteOn, noteOff } = nodes.levain.levainControls;
            expect(noteOn.mock.calls.map((call) => call[0])).toEqual([72, 76, 76]);
            const directNoteOnOrder = noteOn.mock.invocationCallOrder[2]!;
            const releasesAfterDirectKey = noteOff.mock.calls
                .filter((_, index) => noteOff.mock.invocationCallOrder[index]! > directNoteOnOrder)
                .map((call) => call[0]);
            expect(releasesAfterDirectKey).toEqual([72]);
        });

        // Yeast voices start at the key frame plus the worker lookahead, while
        // the key-up releases at its own frame; an instrument that orders its
        // events by frame would see the note-off before the note-on.
        it('releases a generated voice no earlier than its onset', async () => {
            const nodes = keyboard_strip();
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => [
                    {
                        timeSamples: input.sampleTime + 4_800,
                        noteInstanceId: input.noteInstanceId,
                        kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                    },
                ]
            );

            await live.noteOn(0, 60, 100);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            audio_clock.currentTime = 2.05;
            await live.noteOff(0, 60);

            const onsetFrame = nodes.levain.levainControls.noteOn.mock.calls[0]?.[2] as number;
            const releaseFrame = nodes.levain.levainControls.noteOff.mock.calls[0]?.[1] as number;
            expect(onsetFrame).toBe(LIVE_DISPATCH_FRAME + 4_800);
            expect(releaseFrame).toBeGreaterThanOrEqual(onsetFrame);
        });

        it('sends no release through a Yeast the chain gained after the note-on', async () => {
            const nodes = keyboard_strip();
            const begin = vi.spyOn(pendingYeastRelease, 'begin');
            try {
                const live = live_chain([{ id: 'lev-1', type: 'levain' }], async () => []);

                await live.noteOn(0, 60, 100);
                live.chain.devices = [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ];
                await live.noteOff(0, 60);

                expect(live.processNoteOff).not.toHaveBeenCalled();
                expect(begin).not.toHaveBeenCalled();
                expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(
                    60,
                    100,
                    LIVE_DISPATCH_FRAME,
                    0
                );
                expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(60, expect.any(Number), 0);
            } finally {
                begin.mockRestore();
            }
        });

        it('releases the voices of a Yeast swapped for another mid-hold and sends its key-up only to the swapped-out rack', async () => {
            const nodes = keyboard_strip();
            const live = live_chain(
                [
                    { id: 'yeast-a', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => [generated_from_key(67)(input)]
            );

            await live.noteOn(0, 60, 100);
            live.chain.devices = [
                { id: 'yeast-b', type: 'yeast' },
                { id: 'lev-1', type: 'levain' },
            ];
            await live.noteOff(0, 60);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, expect.any(Number), 0);
            // The key-up goes to the rack the key went into, and only while the
            // worker still runs it; whether the new rack stays untouched is the
            // real runtime's to show (removedYeastHeldKey.spec.ts).
            expect(live.processNoteOff).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    rackId: 'yeast-a',
                    isNoteOn: false,
                    note: 60,
                    onlyWhileRackCurrent: true,
                })
            );
        });

        // The rack outlives the Yeast and still holds the key: the key-up
        // reaches it under the instance the note-on gave it, and whatever the
        // rack answers is no longer the musician's to hear.
        it('delivers the key-up to the removed Yeast’s rack under the key’s instance and voices nothing from it', async () => {
            const nodes = keyboard_strip();
            let noteInstanceId: string | undefined;
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async (input) => {
                    noteInstanceId = input.noteInstanceId;
                    return [];
                }
            );
            live.processNoteOff.mockImplementation(async (input) => [
                {
                    timeSamples: 96_300,
                    noteInstanceId: input.noteInstanceId,
                    kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                },
            ]);

            await live.noteOn(0, 60, 100);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            await live.noteOff(0, 60);

            expect(noteInstanceId).toBeDefined();
            expect(live.processNoteOff).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    rackId: 'y',
                    routeId: 'track-1',
                    trackId: 'track-1',
                    isNoteOn: false,
                    note: 60,
                    channel: 0,
                    noteInstanceId,
                    onlyWhileRackCurrent: true,
                })
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('gives the removed Yeast’s key-up no drain callback, so notes the rack drains for it sound nowhere', async () => {
            const nodes = keyboard_strip();
            const live = live_chain(
                [
                    { id: 'y', type: 'yeast' },
                    { id: 'lev-1', type: 'levain' },
                ],
                async () => []
            );
            live.processNoteOff.mockImplementation(async (input) => {
                input.onDrainedEvents?.([
                    {
                        timeSamples: 96_300,
                        noteInstanceId: 'arp:generated:9',
                        kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                    },
                ]);
                return [];
            });

            await live.noteOn(0, 60, 100);
            live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
            await live.noteOff(0, 60);

            expect(live.processNoteOff).toHaveBeenCalledTimes(1);
            expect(live.processNoteOff.mock.calls[0]![0].onDrainedEvents).toBeUndefined();
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('still ends the key’s release when the removed Yeast’s rack rejects the key-up', async () => {
            const nodes = keyboard_strip();
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
            try {
                const live = live_chain(
                    [
                        { id: 'y', type: 'yeast' },
                        { id: 'lev-1', type: 'levain' },
                    ],
                    async (input) => [generated_from_key(67)(input)]
                );
                live.processNoteOff.mockRejectedValue(new Error('worker gone'));

                await live.noteOn(0, 60, 100);
                live.chain.devices = [{ id: 'lev-1', type: 'levain' }];
                await live.noteOff(0, 60);

                expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, expect.any(Number), 0);
                expect(warn).toHaveBeenCalledWith('[MIDI] Removed Yeast key release failed:', expect.any(Error));
            } finally {
                warn.mockRestore();
            }
        });

        // Removing a Yeast edits only the track store: its rack keeps
        // generating and the idle pump the key-down started keeps handing the
        // notes back, so the pump itself has to notice the Yeast is gone.
        describe('the idle pump of a Yeast removed from the chain', () => {
            const LEVAIN_CHAIN: Instrument[] = [
                { id: 'y', type: 'yeast' },
                { id: 'lev-1', type: 'levain' },
            ];
            const LEVAIN_ONLY: Instrument[] = [{ id: 'lev-1', type: 'levain' }];

            /** A key struck through a Yeast whose pump callback the spec holds. */
            async function strike_with_held_pump(
                processNoteOn: (input: RealtimeMidiInput) => Promise<TestMidiEvent[]> = async () => []
            ) {
                const nodes = keyboard_strip();
                let drain: NonNullable<RealtimeMidiInput['onDrainedEvents']> | undefined;
                const live = live_chain(LEVAIN_CHAIN, async (input) => {
                    drain = input.onDrainedEvents;
                    return processNoteOn(input);
                });
                await live.noteOn(0, 60, 100);
                return {
                    nodes,
                    live,
                    drain: (events: TestMidiEvent[]) => drain!(events),
                };
            }

            const generated_note = (note: number, noteInstanceId: string): TestMidiEvent => ({
                timeSamples: 96_240,
                noteInstanceId,
                kind: { type: 'noteOn', channel: 0, note, velocity: 100 },
            });

            it('voices nothing after the key-up of a key whose Yeast was removed', async () => {
                const { nodes, live, drain } = await strike_with_held_pump();

                live.chain.devices = LEVAIN_ONLY;
                await live.noteOff(0, 60);
                const retired = drain([generated_note(69, 'arp:generated:1')]);

                expect(retired).toBe(false);
                expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
            });

            it('voices nothing once the Yeast is removed, before the key comes up', async () => {
                const { nodes, live, drain } = await strike_with_held_pump();

                live.chain.devices = LEVAIN_ONLY;
                const retired = drain([generated_note(69, 'arp:generated:1')]);

                expect(retired).toBe(false);
                expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
                expect(activeNotes.has(createWebMidiNoteKey(0, 60))).toBe(true);
            });

            it('does not revive when the removal is undone after the key comes up', async () => {
                const { nodes, live, drain } = await strike_with_held_pump();

                live.chain.devices = LEVAIN_ONLY;
                await live.noteOff(0, 60);
                live.chain.devices = LEVAIN_CHAIN;
                const retired = drain([generated_note(69, 'arp:generated:1')]);

                expect(retired).toBe(false);
                expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
            });

            it('still ends a generated voice that was sounding when the Yeast was removed', async () => {
                const { nodes, live, drain } = await strike_with_held_pump(async () => [
                    generated_note(67, 'arp:generated:sounding'),
                ]);
                expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);

                live.chain.devices = LEVAIN_ONLY;
                drain([generated_note(69, 'arp:generated:late')]);

                // No rack is left to send the note-off, so the pump that
                // finds the Yeast gone ends the voice itself, key still held.
                expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, expect.any(Number), 0);

                await live.noteOff(0, 60);

                expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledTimes(1);
                expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, expect.any(Number), 0);
            });

            it('leaves a direct key struck on a generated pitch after the removal sounding', async () => {
                const { nodes, live, drain } = await strike_with_held_pump();

                live.chain.devices = LEVAIN_ONLY;
                drain([generated_note(69, 'arp:generated:1')]);
                await live.noteOn(0, 69, 100);
                await live.noteOff(0, 60);

                expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(
                    69,
                    100,
                    expect.any(Number),
                    0
                );
                expect(nodes.levain.levainControls.noteOff).not.toHaveBeenCalled();
            });

            it('keeps voicing drained notes while the Yeast is still in the chain', async () => {
                const { nodes, live, drain } = await strike_with_held_pump();

                await live.noteOff(0, 60);
                const retired = drain([generated_note(69, 'arp:generated:1')]);

                expect(retired).toBeUndefined();
                expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(69, 100, 96_240, 0);
            });
        });
    });

    // A Yeast rack topology change (a processor removed, added or reordered)
    // ends every note the rack had sounding with a forced off for its track,
    // channel and pitch (`yeast.notesOff`, delivered through
    // `releaseCapturedYeastVoices`). The off ends the voice the rack's note-on
    // started, on the instrument that voice sounds on.
    describe('a Yeast rack topology change ending its notes', () => {
        type Instrument = { id: string; type: string; parameterValues?: Record<string, number> };

        function lifecycle_strip() {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const nodes = {
                levain: { type: 'levain', deviceId: 'lev-1', levainControls: voice() },
                fermenter: { type: 'fermenter', deviceId: 'ferm-1', fermenterControls: voice() },
                crumbs: { type: 'builtin-crumbs', deviceId: 'crumbs-1', crumbsControls: voice() },
                toaster: { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() },
            };
            const strip = { gainNode: {}, deviceNodes: Object.values(nodes) };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            return nodes;
        }

        /** Note-on and note-off handlers over `track-1` with the given chain and Yeast output. */
        function yeast_chain(
            instruments: Instrument[],
            processNoteOn: (input: RealtimeMidiInput) => Promise<TestMidiEvent[]>,
            processNoteOff: (input: RealtimeMidiInput) => Promise<TestMidiEvent[]> = async () => []
        ) {
            const devices = [{ id: 'y', type: 'yeast' }, ...instruments];
            const getTrackStoreState = () => ({ tracks: [{ id: 'track-1', devices }], selectedTrackId: 'track-1' });
            return {
                noteOn: handleWebMidiNoteOn._factory(
                    make_dependencies({ getTrackStoreState, processRealtimeMidiInput: processNoteOn })
                ),
                noteOff: handleWebMidiNoteOff._factory({
                    ...make_dependencies({ getTrackStoreState, processRealtimeMidiInput: processNoteOff }),
                    getCompensationDelay: () => 0,
                    stepRecordNoteOff: () => {},
                }),
            };
        }

        /** Yeast generates one note of its own from the key. */
        const generates =
            (note: number) =>
            async (input: RealtimeMidiInput): Promise<TestMidiEvent[]> => [
                {
                    timeSamples: 96_240,
                    noteInstanceId: `lifecycle:${input.noteInstanceId}:${note}`,
                    kind: { type: 'noteOn', channel: 0, note, velocity: 100 },
                },
            ];

        beforeEach(() => {
            pendingYeastRelease.releaseAllPending();
            schedule_device_key_on.mockClear();
            schedule_device_key_off.mockClear();
        });

        it('releases a generated note on the levain ahead of a fermenter, never the fermenter', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain(
                [
                    { id: 'lev-1', type: 'levain' },
                    { id: 'ferm-1', type: 'fermenter' },
                ],
                generates(67)
            );

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-1', 0, 67);
            // The rack reports one off per voice it counted; the voice ends once.
            releaseCapturedYeastVoices('track-1', 0, 67);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, undefined, 0);
            expect(nodes.fermenter.fermenterControls.noteOff).not.toHaveBeenCalled();
        });

        it('releases a generated note on a Crumbs', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain([{ id: 'crumbs-1', type: 'builtin-crumbs' }], generates(72));

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-1', 0, 72);

            const voiceId = nodes.crumbs.crumbsControls.noteOn.mock.calls[0]?.[3]?.voiceId;
            expect(voiceId).toBeTypeOf('number');
            expect(nodes.crumbs.crumbsControls.noteOn).toHaveBeenCalledExactlyOnceWith(72, 100, 96_240, {
                channel: 0,
                voiceId,
            });
            expect(nodes.crumbs.crumbsControls.noteOff).toHaveBeenCalledExactlyOnceWith(
                72,
                undefined,
                0,
                voiceId
            );
        });

        it('releases a generated note on the Toaster pad it struck', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain([{ id: 'toaster-1', type: 'toaster' }], generates(36));

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-1', 0, 36);

            // Note 36 is the low bank's first pad.
            const voiceId = nodes.toaster.toasterControls.noteOn.mock.calls[0]?.[3]?.voiceId;
            expect(voiceId).toBeTypeOf('number');
            expect(nodes.toaster.toasterControls.noteOn).toHaveBeenCalledExactlyOnceWith(0, 100, 60, {
                sampleFrame: 96_240,
                channel: 0,
                voiceId,
            });
            expect(nodes.toaster.toasterControls.noteOff).toHaveBeenCalledExactlyOnceWith(
                0,
                undefined,
                0,
                voiceId
            );
        });

        it('keys a generated note on a Faust instrument off', async () => {
            lifecycle_strip();
            faust_instrument_types.value = new Set(['faust-epiano']);
            const live = yeast_chain([{ id: 'f', type: 'faust-epiano' }], generates(67));

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-1', 0, 67);

            expect(schedule_device_key_on).toHaveBeenCalledExactlyOnceWith('track-1', 'f', 67, 100, 96_240 / 48_000);
            expect(schedule_device_key_off).toHaveBeenCalledExactlyOnceWith(
                'track-1',
                'f',
                67,
                0,
                audio_clock.currentTime
            );
        });

        // A held key's own transformed voice lives on the key, not in the
        // registry; the off ends it there, and the key-up does not end it again.
        it('releases a held key’s transformed voice once, not again at its key-up', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain(
                [{ id: 'lev-1', type: 'levain' }],
                async () => [{ timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } }],
                // The key-up's own transformed off reaches the release as well.
                async () => [{ timeSamples: 96_500, kind: { type: 'noteOff', channel: 0, note: 67 } }]
            );

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-1', 0, 67);

            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, undefined, 0);

            await live.noteOff(0, 60);

            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledOnce();
        });

        it('leaves another track’s and another channel’s voices sounding', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain([{ id: 'lev-1', type: 'levain' }], generates(67));

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-2', 0, 67);
            releaseCapturedYeastVoices('track-1', 1, 67);

            expect(nodes.levain.levainControls.noteOff).not.toHaveBeenCalled();
        });

        // A held key's transformed voice carries no note instance id, so it is
        // found on the held key itself: only its own track and channel reach it.
        it('leaves another track’s and another channel’s held key voice sounding', async () => {
            const nodes = lifecycle_strip();
            const live = yeast_chain([{ id: 'lev-1', type: 'levain' }], async () => [
                { timeSamples: 96_240, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
            ]);

            await live.noteOn(0, 60, 100);
            releaseCapturedYeastVoices('track-2', 0, 67);
            releaseCapturedYeastVoices('track-1', 1, 67);

            expect(nodes.levain.levainControls.noteOn).toHaveBeenCalledExactlyOnceWith(67, 100, 96_240, 0);
            expect(nodes.levain.levainControls.noteOff).not.toHaveBeenCalled();

            releaseCapturedYeastVoices('track-1', 0, 67);

            expect(nodes.levain.levainControls.noteOff).toHaveBeenCalledExactlyOnceWith(67, undefined, 0);
        });
    });

    // A key on a Toaster child is a pad of the parent's kit, whatever
    // instrument sits ahead of the Toaster in the parent's chain; the notes
    // Yeast generates from that key reach the same pad.
    describe('a Yeast on a Toaster child’s instrument track', () => {
        it('voices generated notes on the child’s Toaster pad, never on the instrument ahead of it', async () => {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const levain = { type: 'levain', deviceId: 'lev-1', levainControls: voice() };
            const toaster = { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() };
            const strip = { gainNode: {}, deviceNodes: [levain, toaster] };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            target_track_id.value = 'child-1';
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'parent',
                                devices: [
                                    { id: 'y', type: 'yeast' },
                                    { id: 'lev-1', type: 'levain' },
                                    { id: 'toaster-1', type: 'toaster' },
                                ],
                            },
                            { id: 'child-0', parentId: 'parent', devices: [] },
                            { id: 'child-1', parentId: 'parent', devices: [] },
                        ],
                        selectedTrackId: 'child-1',
                    }),
                    processRealtimeMidiInput: async (input: RealtimeMidiInput): Promise<TestMidiEvent[]> => [
                        {
                            timeSamples: 96_240,
                            noteInstanceId: input.noteInstanceId,
                            kind: { type: 'noteOn', channel: 0, note: 62, velocity: 100 },
                        },
                    ],
                })
            );

            await fn(0, 60, 100);

            const voiceId = toaster.toasterControls.noteOn.mock.calls[0]?.[3]?.voiceId;
            expect(voiceId).toBeTypeOf('number');
            expect(toaster.toasterControls.noteOn).toHaveBeenCalledExactlyOnceWith(1, 100, 62, {
                sampleFrame: 96_240,
                channel: 0,
                voiceId,
            });
            expect(levain.levainControls.noteOn).not.toHaveBeenCalled();
        });
    });

    describe('a direct key on a Toaster child’s instrument track', () => {
        it.each([
            { name: 'levain', ahead: { id: 'lev-1', type: 'levain' } },
            { name: 'faust instrument', ahead: { id: 'faust-1', type: 'faust-epiano' } },
            { name: 'drum kit', ahead: { id: 'kit-1', type: 'builtin-drum-machine-808', parameterValues: { kit: 0 } } },
        ])('plays the child’s Toaster pad, never the $name ahead of the Toaster', async ({ ahead }) => {
            faust_instrument_types.value = new Set(['faust-epiano']);
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const levain = { type: 'levain', deviceId: 'lev-1', levainControls: voice() };
            const toaster = { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() };
            const strip = { gainNode: {}, deviceNodes: [levain, toaster] };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            target_track_id.value = 'child-1';
            const schedule_drum_kit_note = vi.fn();
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({
                        tracks: [
                            {
                                id: 'parent',
                                devices: [ahead, { id: 'toaster-1', type: 'toaster' }],
                            },
                            { id: 'child-0', parentId: 'parent', devices: [] },
                            { id: 'child-1', parentId: 'parent', devices: [] },
                        ],
                        selectedTrackId: 'child-1',
                    }),
                    getDrumKitDefByIndex: (index: number) => ({ id: `kit-def-${index}` }),
                    scheduleDrumKitNote: schedule_drum_kit_note,
                })
            );

            await fn(0, 60, 100);

            expect(toaster.toasterControls.noteOn).toHaveBeenCalledExactlyOnceWith(1, 100, 60, {
                sampleFrame: LIVE_DISPATCH_FRAME,
                channel: 0,
                voiceId: expect.any(Number),
            });
            expect(activeNotes.get(createWebMidiNoteKey(0, 60))?.toasterRoute).toEqual({
                deviceId: 'toaster-1',
                pad: 1,
            });
            expect(levain.levainControls.noteOn).not.toHaveBeenCalled();
            expect(start_faust_note).not.toHaveBeenCalled();
            expect(schedule_drum_kit_note).not.toHaveBeenCalled();
        });
    });

    // Note-off and panic release the very node the note-on played. With two
    // nodes of one kind and the receiver's own not yet built, the note plays
    // the other; a lookup by kind or by the receiver's id after its node is
    // built would release the receiver instead, a node that never sounded.
    describe.each([
        { type: 'fermenter', controls: 'fermenterControls', key: 60, keyUp: [60, expect.any(Number), 0], panic: [60] },
        {
            type: 'grand-boule',
            controls: 'grandBouleControls',
            key: 60,
            keyUp: [60, expect.any(Number), 0, 0],
            panic: [60],
        },
        { type: 'levain', controls: 'levainControls', key: 60, keyUp: [60, expect.any(Number), 0], panic: [60] },
        {
            type: 'builtin-crumbs',
            controls: 'crumbsControls',
            key: 60,
            keyUp: [60, expect.any(Number), 0, expect.any(Number)],
            panic: [60],
        },
        // Note 36 is the low bank's first pad.
        {
            type: 'toaster',
            controls: 'toasterControls',
            key: 36,
            keyUp: [0, undefined, 0, expect.any(Number)],
            panic: [0],
        },
    ])('a $type note played on another $type node than the receiver', ({ type, controls, key, keyUp, panic }) => {
        function two_nodes() {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const receiverVoice = voice();
            const otherVoice = voice();
            const receiverNode = { type, deviceId: `${type}-a`, [controls]: receiverVoice };
            const otherNode = { type, deviceId: `${type}-b`, [controls]: otherVoice };
            const strip = { gainNode: {}, deviceNodes: [otherNode] };
            ensure_track_strip.mockReturnValue(strip);
            get_track_strip.mockReturnValue(strip);
            const getTrackStoreState = () => ({
                tracks: [
                    {
                        id: 'track-1',
                        devices: [
                            { id: `${type}-a`, type },
                            { id: `${type}-b`, type },
                        ],
                    },
                ],
                selectedTrackId: 'track-1',
            });
            return {
                receiverVoice,
                otherVoice,
                /** The receiver's node finishes building, ahead of the other in strip order. */
                buildReceiver: () => strip.deviceNodes.unshift(receiverNode),
                noteOn: handleWebMidiNoteOn._factory(make_dependencies({ getTrackStoreState })),
                noteOff: handleWebMidiNoteOff._factory({
                    ...make_dependencies({ getTrackStoreState }),
                    getCompensationDelay: () => 0,
                    stepRecordNoteOff: () => {},
                }),
            };
        }

        it('releases the played node on key-up', async () => {
            const nodes = two_nodes();

            await nodes.noteOn(0, key, 100);
            nodes.buildReceiver();
            await nodes.noteOff(0, key);

            expect(nodes.otherVoice.noteOn).toHaveBeenCalledTimes(1);
            expect(nodes.otherVoice.noteOff).toHaveBeenCalledExactlyOnceWith(...keyUp);
            expect(nodes.receiverVoice.noteOff).not.toHaveBeenCalled();
        });

        it('releases the played node on panic', async () => {
            const nodes = two_nodes();

            await nodes.noteOn(0, key, 100);
            nodes.buildReceiver();
            releaseAllActiveNotes({ getTrackStrip: get_track_strip, releaseNativeNote: () => {} });

            expect(nodes.otherVoice.noteOff).toHaveBeenCalledExactlyOnceWith(...panic);
            expect(nodes.receiverVoice.noteOff).not.toHaveBeenCalled();
        });
    });

    describe('MIDI output track routing', () => {
        const routedState = (
            options: {
                sourceMuted?: boolean;
                sourceDisabled?: boolean;
                destinationType?: string;
                externalInstanceId?: string;
            } = {}
        ) => {
            const device: {
                id: string;
                type: string;
                bypassed: boolean;
                parameterValues: Record<string, number>;
                externalInstanceId?: string;
            } = {
                id: 'dest-instrument',
                type: options.destinationType ?? 'builtin-crumbs',
                bypassed: false,
                parameterValues: {},
            };
            if (options.externalInstanceId !== undefined) {
                device.externalInstanceId = options.externalInstanceId;
            }
            return {
                tracks: [
                    {
                        id: 'source-track',
                        kind: 'midi' as const,
                        midiOutputTrackId: 'dest-track',
                        devices: [],
                        clips: [],
                        muted: options.sourceMuted ?? false,
                        disabled: options.sourceDisabled ?? false,
                    },
                    {
                        id: 'dest-track',
                        kind: 'midi' as const,
                        midiOutputTrackId: null,
                        devices: [device],
                        clips: [],
                    },
                ],
                selectedTrackId: 'source-track',
            };
        };

        it('sends a routed note to the destination Crumbs with a source-owned voice identity', async () => {
            target_track_id.value = 'source-track';
            const crumbsNoteOn = vi.fn<CrumbsNoteOnCall>();
            ensure_track_strip.mockReturnValue({
                gainNode: { id: 'dest-gain' },
                deviceNodes: [
                    {
                        deviceId: 'dest-instrument',
                        type: 'builtin-crumbs',
                        ready: true,
                        crumbsControls: { ready: true, noteOn: crumbsNoteOn },
                    },
                ],
            });
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => routedState(),
                    getSynthParamsForTrack: vi.fn(),
                })
            );

            await fn(2, 60, 100);

            expect(ensure_track_strip).toHaveBeenCalledExactlyOnceWith('dest-track');
            expect(crumbsNoteOn).toHaveBeenCalledExactlyOnceWith(60, 100, LIVE_DISPATCH_FRAME, {
                channel: 2,
                voiceId: expect.any(Number),
            });
            const voiceId = crumbsNoteOn.mock.calls[0]?.[3]?.voiceId;
            const held = activeNotes.get(createWebMidiNoteKey(2, 60));
            expect(held?.trackId).toBe('source-track');
            expect(held?.instrumentTrackId).toBe('dest-track');
            expect(held?.voiceId).toBe(voiceId);
            expect(held?.crumbsDeviceId).toBe('dest-instrument');
        });

        it('routes a native carried Crumbs note to the destination with its source identity', async () => {
            target_track_id.value = 'source-track';
            const sendNativeLiveMidiNote = vi.fn(async (_input: { voiceId?: number }) => true);
            ensure_track_strip.mockReturnValue({ gainNode: { id: 'dest-gain' }, deviceNodes: [] });
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => routedState(),
                    isDeviceCarriedByNativeSession: () => true,
                    takesCarriedNativeNotes: (type: string) => type === 'builtin-crumbs',
                    sendNativeLiveMidiNote,
                })
            );

            await fn(2, 60, 100);

            expect(ensure_track_strip).toHaveBeenCalledExactlyOnceWith('dest-track');
            expect(sendNativeLiveMidiNote).toHaveBeenCalledExactlyOnceWith({
                trackId: 'dest-track',
                deviceId: 'dest-instrument',
                note: 60,
                velocity: 100,
                channel: 2,
                voiceId: expect.any(Number),
                isNoteOn: true,
            });
            const held = activeNotes.get(createWebMidiNoteKey(2, 60));
            expect(held?.nativeVoiceId).toBe(sendNativeLiveMidiNote.mock.calls[0]?.[0]?.voiceId);
        });

        it('routes a live note to a hosted destination instead of the source track', async () => {
            target_track_id.value = 'source-track';
            const sendNativeLiveMidiNote = vi.fn(async (_input: { voiceId?: number }) => true);
            ensure_track_strip.mockReturnValue({ gainNode: { id: 'dest-gain' }, deviceNodes: [] });
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () =>
                        routedState({
                            destinationType: 'external-plugin',
                            externalInstanceId: 'planned-instance-1',
                        }),
                    isDeviceCarriedByNativeSession: () => true,
                    takesCarriedNativeNotes: () => false,
                    sendNativeLiveMidiNote,
                })
            );

            await fn(0, 64, 90);

            expect(sendNativeLiveMidiNote).toHaveBeenCalledExactlyOnceWith({
                trackId: 'dest-track',
                deviceId: 'dest-instrument',
                note: 64,
                velocity: 90,
                channel: 0,
                isNoteOn: true,
            });
        });

        it.each(['muted', 'disabled'] as const)(
            'withholds a routed note-on from a %s source but keeps its held note for key-up',
            async (withheldField) => {
                target_track_id.value = 'source-track';
                const getSynthParamsForTrack = vi.fn();
                const sendNativeLiveMidiNote = vi.fn(async (_input: { voiceId?: number }) => true);
                const fn = handleWebMidiNoteOn._factory(
                    make_dependencies({
                        getSynthParamsForTrack,
                        sendNativeLiveMidiNote,
                        getTrackStoreState: () =>
                            routedState(withheldField === 'muted' ? { sourceMuted: true } : { sourceDisabled: true }),
                    })
                );

                await fn(2, 60, 100);

                expect(ensure_track_strip).not.toHaveBeenCalled();
                expect(getSynthParamsForTrack).not.toHaveBeenCalled();
                expect(sendNativeLiveMidiNote).not.toHaveBeenCalled();
                const held = activeNotes.get(createWebMidiNoteKey(2, 60));
                expect(held?.trackId).toBe('source-track');
                expect(held?.instrumentTrackId).toBe('dest-track');
                expect(held?.crumbsDeviceId).toBeUndefined();
                expect(held?.nativeDeviceId).toBeUndefined();
            }
        );

        it.each([
            [
                'a missing destination',
                [
                    {
                        id: 'source-track',
                        kind: 'midi' as const,
                        midiOutputTrackId: 'missing-track',
                        devices: [],
                        clips: [],
                    },
                ],
            ],
            [
                'a routing cycle',
                [
                    {
                        id: 'source-track',
                        kind: 'midi' as const,
                        midiOutputTrackId: 'hop-track',
                        devices: [],
                        clips: [],
                    },
                    {
                        id: 'hop-track',
                        kind: 'midi' as const,
                        midiOutputTrackId: 'source-track',
                        devices: [],
                        clips: [],
                    },
                ],
            ],
        ])('plays nothing for %s and leaves active notes empty', async (_case, tracks) => {
            target_track_id.value = 'source-track';
            const fn = handleWebMidiNoteOn._factory(
                make_dependencies({
                    getTrackStoreState: () => ({ tracks, selectedTrackId: 'source-track' }),
                })
            );

            await fn(2, 60, 100);

            expect(ensure_track_strip).not.toHaveBeenCalled();
            expect(activeNotes.size).toBe(0);
            expect(channelToNote.size).toBe(0);
        });
    });
});
