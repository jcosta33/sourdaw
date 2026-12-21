import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultTransportState,
    playheadPositionRef,
    setGestureClockSource,
    transportStore,
} from '#/modules/Transport/stores';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import {
    type RealtimeMidiEvent,
    type RealtimeMidiInput,
} from '../../../repositories/webMidi/realtimeMidiProcessorState';

const mpe_enabled = vi.hoisted(() => ({ value: false }));
const get_track_strip = vi.hoisted(() => vi.fn());
const ensure_track_strip = vi.hoisted(() =>
    vi.fn(() => ({ gainNode: {}, deviceNodes: [] as Array<Record<string, unknown>> }))
);
const audio_clock = vi.hoisted(() => ({ currentTime: 2, sampleRate: 48000, baseLatency: 0, outputLatency: 0 }));
const schedule_device_key_on = vi.hoisted(() => vi.fn());
/** Stand-in for the PluginHost Faust registry: which device types are Faust instruments. */
const faust_instrument_types = vi.hoisted(() => ({ value: new Set<string>() }));

vi.mock('#/modules/Arrangement/useCases', () => ({
    isRecordingMidiInputExcluded: () => false,
    admitRecordingMidiNoteOff: () => undefined,
    admitRecordingMidiNoteOn: () => undefined,
    admitRecordingMidiExpression: () => undefined,
    findOpenRecordingMidiAdmission: () => undefined,
    findOpenRecordingMidiMemberAdmission: () => undefined,
    getRecordingMidiAdmission: () => undefined,
    retireRecordingMidiAdmission: () => undefined,
    takeOwnsRecordingRoot: () => true,
}));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        isRecordingMidiInputExcluded: () => false,
        admitRecordingMidiNoteOn: () => null,
        admitRecordingMidiNoteOff: () => undefined,
        admitRecordingMidiExpression: () => undefined,
        findOpenRecordingMidiAdmission: () => undefined,
        findOpenRecordingMidiMemberAdmission: () => undefined,
        getRecordingMidiAdmission: () => undefined,
        retireRecordingMidiAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
    },
}));

type TestMidiEvent = {
    timeSamples: number;
    kind: { type: 'noteOff'; channel: number; note: number };
};

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => mpe_enabled.value,
}));
vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({ getTargetTrackId: () => 'track-1' }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    const engine_double = {
        context: audio_clock,
        getTrackStrip: get_track_strip,
        ensureTrackStrip: ensure_track_strip,
        scheduleDeviceKeyOn: schedule_device_key_on,
        scheduleDeviceKeyOff: vi.fn(),
    };
    return {
        AudioEngineToken: engine_double,
        readAudioEngine: () => engine_double,
        applyNoteExpression: () => {},
        getCompensationDelay: () => 0,
        getDefaultBendRangeSemitones: () => 48,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        getFactoryDrumKitByIndex: () => null,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isDeviceCarriedByNativeSession: () => false,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        sendNativeLiveMidiChannel: async () => true,
        releaseNativeLiveHolds: async () => undefined,
        discardNativeLiveHoldReleases: async () => undefined,
        sendNativeLiveMidiControl: async () => true,
        sendNativeLiveMidiNote: async () => true,
        takesCarriedNativeNotes: () => false,
        startFaustNote: vi.fn(() => () => {}),
        builtinSynthVoice: { read: vi.fn() },
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
    };
});

// The real AudioEngine barrel the capability answers come from reads these.
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        registerFaustDSP: vi.fn(),
        isFaustInstrumentModule: (moduleId: string) => faust_instrument_types.value.has(moduleId),
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        isFaustModule: actual.isFaustModule,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
    };
});

const { handleWebMidiNoteOff } = await import('../handleWebMidiNoteOff');
const { handleWebMidiNoteOn } = await import('../handleWebMidiNoteOn');
const { handleWebMidiChannelPressure } = await import('../handleWebMidiChannelPressure');
const { handleWebMidiPitchBend } = await import('../handleWebMidiPitchBend');
const { handleWebMidiCC } = await import('../handleWebMidiCC');
const { activeNotes, channelToNote } = await import('../../../repositories/webMidi/state');
const { resetChannelControllerState } = await import('../../../repositories/webMidi/resetChannelControllerState');

type HandleWebMidiNoteOffDependencies = Parameters<typeof handleWebMidiNoteOff._factory>[0];

function make_dependencies(
    overrides: Partial<HandleWebMidiNoteOffDependencies> = {}
): HandleWebMidiNoteOffDependencies {
    return {
        getCompensationDelay: () => 0,
        getTrackStoreState: () => ({
            tracks: [
                {
                    id: 'track-1',
                    armed: true,
                    devices: [],
                    clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 8 }],
                },
            ],
            selectedTrackId: 'track-1',
        }),
        getTransportStoreValue: () => ({
            isRecording: true,
            overdubEnabled: false,
            isLooping: false,
            tempo: 120,
        }),
        playheadPositionRef: { current: 4 },
        createMidiNote: () => ({
            id: 'note-1',
            pitch: 60,
            startBeat: 4,
            duration: 2,
            velocity: 100,
        }),
        appendRecordedMidiNote: () => {},
        bufferRecordedMidiCC: () => {},
        bufferRecordedMidiPitchBend: () => {},
        getSynthParamsForTrack: () => ({ release: 0.3 }),
        processRealtimeMidiInput: async () => [],
        stepRecordNoteOff: () => {},
        eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiNote: async () => true,
        takesCarriedNativeNotes: () => false,
        ...overrides,
    };
}

/**
 * Frame a live release lands on with the harness clock at 2 s / 48 kHz and no
 * event timestamp: the arrival frame plus the one-render-quantum scheduling
 * budget `resolveInputDispatchFrame` applies (audit MD-1).
 */
const LIVE_DISPATCH_FRAME = 96_128;
/** The same instant in seconds, for the fallback oscillator's release ramp. */
const LIVE_DISPATCH_TIME = LIVE_DISPATCH_FRAME / 48_000;
describe('handleWebMidiNoteOff', () => {
    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
        get_track_strip.mockReset();
        mpe_enabled.value = false;
        audio_clock.currentTime = 2;
        audio_clock.baseLatency = 0;
        audio_clock.outputLatency = 0;
    });

    it('should append recorded notes through the MIDI-owned append use case', async () => {
        const recorded_note = {
            id: 'note-recorded',
            pitch: 60,
            startBeat: 4,
            duration: 2,
            velocity: 100,
        };
        const create_midi_note = vi.fn(() => recorded_note);
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: typeof recorded_note }) => void>();
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: create_midi_note,
                appendRecordedMidiNote: append_recorded_midi_note,
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
        });

        await fn(0, 60, 0);

        expect(create_midi_note).toHaveBeenCalledWith(60, 4, 2, 100);
        expect(append_recorded_midi_note).toHaveBeenCalledWith({
            clipId: 'clip-1',
            note: { ...recorded_note, channel: 0 },
        });
    });

    it('should route Yeast note-off events through the rack to the instrument', async () => {
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number) => void>();
        const process_realtime_midi_input = vi.fn(async (): Promise<TestMidiEvent[]> => [
            { timeSamples: 96_360, kind: { type: 'noteOff', channel: 0, note: 67 } },
        ]);
        const fn = handleWebMidiNoteOff._factory(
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
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: process_realtime_midi_input,
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                { type: 'fermenter', deviceId: 'ferm-1', fermenterControls: { noteOff: fermenter_note_off } },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
            yeastVoiceReleases: new Map([[67, (frame) => fermenter_note_off(67, frame)]]),
        });

        await fn(0, 60);

        expect(process_realtime_midi_input).toHaveBeenCalledTimes(1);
        expect(fermenter_note_off).toHaveBeenCalledWith(67, 96_360);
    });

    it('dispatches a missed Yeast note-off deadline at the current AudioContext frame', async () => {
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiNoteOff._factory(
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
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: async (): Promise<TestMidiEvent[]> => [
                    { timeSamples: 95_000, kind: { type: 'noteOff', channel: 0, note: 67 } },
                ],
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                { type: 'fermenter', deviceId: 'ferm-1', fermenterControls: { noteOff: fermenter_note_off } },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
            yeastVoiceReleases: new Map([[67, (frame) => fermenter_note_off(67, frame)]]),
        });

        await fn(0, 60);

        expect(fermenter_note_off).toHaveBeenCalledWith(67, 96_000);
    });

    // The instance-keyed guard in the drained stream: a note-off whose
    // instance id resolves nowhere in the shared registry — a repeat, or an
    // unknown identity — must stop there, not fall through to the source-pitch
    // step release the pending snapshot holds at that pitch.
    it('keeps the pending step voice when a drained instance-keyed note-off resolves nowhere', async () => {
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const fn = handleWebMidiNoteOff._factory(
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
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: async (): Promise<RealtimeMidiEvent[]> => [
                    {
                        timeSamples: 96_360,
                        // A stale or unknown generated identity: the registry
                        // holds no such voice on this route.
                        noteInstanceId: 'arp-1:ghost:1',
                        kind: { type: 'noteOff', channel: 0, note: 67 },
                    },
                ],
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                { type: 'fermenter', deviceId: 'ferm-1', fermenterControls: { noteOff: fermenter_note_off } },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
            yeastVoiceReleases: new Map([[67, (frame) => fermenter_note_off(67, frame)]]),
        });

        await fn(0, 60);

        // The unresolved instance note-off is consumed by the guard; the step
        // voice the pending snapshot holds survives it.
        expect(fermenter_note_off).not.toHaveBeenCalled();
    });

    it('voices a generated note the idle pump drains for a release-triggered rack (#4870)', async () => {
        let drainEvents: ((events: readonly RealtimeMidiEvent[]) => boolean | void) | undefined;
        const schedule_note = vi.fn(() => null);
        // The idle pump parks its first drain round behind a tick; the spec
        // fires it after the handler returned, mirroring the manual-tick
        // harness of the startYeastIdleDrain spec.
        const drained_ticks: Array<() => void> = [];
        const generated_note_on: RealtimeMidiEvent = {
            timeSamples: 129_840,
            noteInstanceId: 'arp-1:generated:1',
            durationSamples: 33_600,
            kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
        };
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [{ id: 'yeast-1', type: 'yeast' }],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                scheduleNote: schedule_note,
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    drained_ticks.push(() => drainEvents?.([generated_note_on]));
                    return [];
                },
            })
        );
        get_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        await fn(0, 60);
        expect(drainEvents).toBeTypeOf('function');

        // The transport is stopped, so the idle pump is the only driver of the
        // blocks after the release; its batch of release-emitted generated
        // notes must voice, not drop.
        drained_ticks.shift()!();
        expect(schedule_note).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            67,
            129_840 / 48_000,
            33_600 / 48_000,
            100,
            expect.anything()
        );
    });

    it('retires the release-triggered idle pump once its Yeast is removed from the chain (#5222)', async () => {
        let drainEvents: ((events: readonly RealtimeMidiEvent[]) => boolean | void) | undefined;
        const schedule_note = vi.fn(() => null);
        let devices = [{ id: 'yeast-1', type: 'yeast' }];
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices }],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                scheduleNote: schedule_note,
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    return [];
                },
            })
        );
        get_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        await fn(0, 60);
        devices = [];
        const retired = drainEvents?.([
            {
                timeSamples: 129_840,
                noteInstanceId: 'arp-1:generated:1',
                durationSamples: 33_600,
                kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
            },
        ]);

        expect(retired).toBe(false);
        expect(schedule_note).not.toHaveBeenCalled();
    });

    // The key is already up when its release block starts a voice with no
    // note instance, so the voice has no held note to live on; the release
    // session keeps it, and the session's own source-pitch note-off ends it.
    it('releases a voice the release block started with no note instance of its own', async () => {
        let drainEvents: ((events: readonly RealtimeMidiEvent[]) => boolean | void) | undefined;
        const fermenter_note_on =
            vi.fn<(note: number, velocity: number, sampleFrame?: number, channel?: number) => void>();
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const fn = handleWebMidiNoteOff._factory(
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
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: async (input: RealtimeMidiInput): Promise<RealtimeMidiEvent[]> => {
                    drainEvents = input.onDrainedEvents;
                    return [{ timeSamples: 96_480, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } }];
                },
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'ferm-1',
                    fermenterControls: { noteOn: fermenter_note_on, noteOff: fermenter_note_off },
                },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        await fn(0, 60);

        expect(fermenter_note_on).toHaveBeenCalledExactlyOnceWith(67, 100, 96_480, 0);

        drainEvents?.([{ timeSamples: 129_840, kind: { type: 'noteOff', channel: 0, note: 67 } }]);

        expect(fermenter_note_off).toHaveBeenCalledExactlyOnceWith(67, 129_840, 0);
    });

    it('voices the ingress generated note of a release block and its drained note-off releases it (#4870)', async () => {
        let drainEvents: ((events: readonly RealtimeMidiEvent[]) => boolean | void) | undefined;
        const fermenter_note_on =
            vi.fn<(note: number, velocity: number, sampleFrame?: number, channel?: number) => void>();
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const generated_note_on: RealtimeMidiEvent = {
            timeSamples: 96_480,
            noteInstanceId: 'arp-1:generated:1',
            durationSamples: 33_600,
            kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
        };
        const fn = handleWebMidiNoteOff._factory(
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
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    // The rack answers the release block itself with the tail's
                    // first generated note, before any pump drain runs.
                    return [generated_note_on];
                },
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'ferm-1',
                    fermenterControls: { noteOn: fermenter_note_on, noteOff: fermenter_note_off },
                },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        await fn(0, 60);

        // The tail's first note rides the release block's own ingress batch,
        // so it must voice there, not wait for a pump drain that never
        // carries it again.
        expect(fermenter_note_on).toHaveBeenCalledWith(67, 100, 96_480, 0);

        // The pump's later note-off for that voice releases it through the
        // registration the ingress voicing made.
        drainEvents?.([
            {
                timeSamples: 129_840,
                noteInstanceId: 'arp-1:generated:1',
                kind: { type: 'noteOff', channel: 0, note: 67 },
            },
        ]);
        expect(fermenter_note_off).toHaveBeenCalledWith(67, 129_840, 0);
    });

    // #4870 — one pump per rack route means a second input supersedes the
    // first session's pump, but the in-flight window still delivers through
    // the retired session's closure. A generated note voiced there must be
    // releasable by the SUPERSEDING session's drain: the shared registry is
    // keyed per route, so the note-off resolves the voice the other session
    // started instead of being consumed and dropped to ring indefinitely.
    it("releases a superseded session's generated voice through the superseding session's drain (#4870)", async () => {
        const closures: Array<(events: readonly RealtimeMidiEvent[]) => boolean | void> = [];
        const fermenter_note_on =
            vi.fn<(note: number, velocity: number, sampleFrame?: number, channel?: number) => void>();
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const yeast_deps = make_dependencies({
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
            getTransportStoreValue: () => ({ isRecording: false }),
            stepRecordNoteOn: () => {},
            processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                closures.push(input.onDrainedEvents!);
                return [];
            },
        });
        const release = handleWebMidiNoteOff._factory(yeast_deps);
        const strike = handleWebMidiNoteOn._factory({ ...yeast_deps, handleWebMidiNoteOff: release });
        // The note-on handler voices through `ensureTrackStrip`, the note-off
        // through `getTrackStrip`; the fermenter answers on both.
        const liveStrip = {
            gainNode: {},
            deviceNodes: [
                {
                    type: 'fermenter',
                    deviceId: 'ferm-1',
                    fermenterControls: { noteOn: fermenter_note_on, noteOff: fermenter_note_off },
                },
            ],
        };
        const defaultEnsureStrip =
            ensure_track_strip.getMockImplementation() ?? (() => ({ gainNode: {}, deviceNodes: [] }));
        ensure_track_strip.mockReturnValue(liveStrip);
        get_track_strip.mockReturnValue(liveStrip);
        try {
            // Session 1 strikes the source note; session 2's strike supersedes
            // its pump while the in-flight window is still out.
            await strike(0, 60, 100);
            await strike(0, 62, 100);
            expect(closures.length).toBe(2);

            // The retired session's closure voices its generated note on the
            // fermenter.
            closures[0]!([
                {
                    timeSamples: 96_240,
                    noteInstanceId: 'arp-1:generated:1',
                    durationSamples: 33_600,
                    kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
                },
            ]);
            expect(fermenter_note_on).toHaveBeenCalledWith(67, 100, 96_240, 0);

            // The superseding session's drain carries that voice's note-off: it
            // must release the voice the retired session started.
            closures[1]!([
                {
                    timeSamples: 129_840,
                    noteInstanceId: 'arp-1:generated:1',
                    kind: { type: 'noteOff', channel: 0, note: 67 },
                },
            ]);
            expect(fermenter_note_off).toHaveBeenCalledWith(67, 129_840, 0);

            // The source note's own release then finds the voice already
            // released — exactly once, no double fire.
            await release(0, 60, 0);
            expect(fermenter_note_off).toHaveBeenCalledTimes(1);
        } finally {
            ensure_track_strip.mockImplementation(defaultEnsureStrip);
        }
    });

    it('stops voicing drained events after the input was reset (#4870)', async () => {
        let drainEvents: ((events: readonly RealtimeMidiEvent[]) => boolean | void) | undefined;
        const schedule_note = vi.fn(() => null);
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [{ id: 'yeast-1', type: 'yeast' }],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                scheduleNote: schedule_note,
                processRealtimeMidiInput: async (input: RealtimeMidiInput) => {
                    drainEvents = input.onDrainedEvents;
                    return [];
                },
            })
        );
        get_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        await fn(0, 60);
        resetChannelControllerState();

        // A stale pump's batch after the reset voices nothing and cancels the
        // drain that produced it.
        expect(
            drainEvents?.([
                {
                    timeSamples: 129_840,
                    noteInstanceId: 'arp-1:generated:1',
                    kind: { type: 'noteOff', channel: 0, note: 67 },
                },
            ])
        ).toBe(false);
        expect(schedule_note).not.toHaveBeenCalled();
    });

    it('releases a Yeast note on its originating track after selection changes', async () => {
        const fermenter_note_off = vi.fn<(note: number, sampleFrame?: number) => void>();
        const process_realtime_midi_input = vi.fn(async (): Promise<TestMidiEvent[]> => [
            { timeSamples: 96_480, kind: { type: 'noteOff', channel: 0, note: 67 } },
        ]);
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-a',
                            devices: [
                                { id: 'yeast-a', type: 'yeast' },
                                { id: 'ferm-a', type: 'fermenter' },
                            ],
                        },
                        { id: 'track-b', devices: [] },
                    ],
                    selectedTrackId: 'track-b',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                processRealtimeMidiInput: process_realtime_midi_input,
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                { type: 'fermenter', deviceId: 'ferm-a', fermenterControls: { noteOff: fermenter_note_off } },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-a',
            yeastVoiceReleases: new Map([[67, (frame) => fermenter_note_off(67, frame)]]),
        });

        await fn(0, 60);

        expect(process_realtime_midi_input).toHaveBeenCalledWith(expect.objectContaining({ trackId: 'track-a' }));
        expect(get_track_strip).not.toHaveBeenCalled();
        expect(fermenter_note_off).toHaveBeenCalledWith(67, 96_480);
    });

    it('should release a live synth oscillator through its envelope', async () => {
        const set_target_at_time = vi.fn<(target: number, startTime: number, timeConstant: number) => void>();
        const cancel_scheduled_values = vi.fn<(cancelTime: number) => void>();
        const stop = vi.fn<(when: number) => void>();
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [] }],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                getSynthParamsForTrack: () => ({ release: 0.6 }),
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 64), {
            channel: 0,
            note: 64,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            osc: {
                _env: {
                    gain: {
                        cancelScheduledValues: cancel_scheduled_values,
                        setTargetAtTime: set_target_at_time,
                    },
                },
                stop,
            } as unknown as OscillatorNode & { _env?: GainNode },
        });

        await fn(0, 64);

        expect(cancel_scheduled_values).toHaveBeenCalledWith(LIVE_DISPATCH_TIME);
        expect(set_target_at_time).toHaveBeenCalledWith(0, LIVE_DISPATCH_TIME, 0.6 / 3);
        expect(stop).toHaveBeenCalledWith(LIVE_DISPATCH_TIME + 0.6 + 0.05);
    });

    it('should pass Grand Boule release velocity to controls and event payloads', async () => {
        const grand_boule_note_off =
            vi.fn<(note: number, pad: number | undefined, releaseVelocity: number, channel?: number) => void>();
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
                    selectedTrackId: 'track-1',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
                eventBus: {
                    emit: (type: string, payload: Record<string, unknown>) => {
                        emitted.push({ type, payload });
                        return Promise.resolve();
                    },
                    on: () => () => {},
                },
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: { noteOff: grand_boule_note_off } },
            ],
        });
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            grandBouleDeviceId: 'gb-1',
        });

        await fn(0, 60, 96 / 127);

        expect(grand_boule_note_off).toHaveBeenCalledWith(60, LIVE_DISPATCH_FRAME, 96 / 127, 0);
        expect(emitted).toContainEqual({
            type: 'midi.noteOff',
            payload: { deviceId: 'gb-1', midiNote: 60, releaseVelocity: 96 / 127 },
        });
    });

    it('releases same-pitch notes on two channels through their original tracks', async () => {
        const note_off_a = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const note_off_b = vi.fn<(note: number, sampleFrame?: number, channel?: number) => void>();
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        { id: 'track-a', devices: [{ id: 'ferm-a', type: 'fermenter' }] },
                        { id: 'track-b', devices: [{ id: 'ferm-b', type: 'fermenter' }] },
                    ],
                    selectedTrackId: 'track-b',
                }),
                getTransportStoreValue: () => ({ isRecording: false }),
            })
        );
        get_track_strip.mockImplementation((trackId: string) => ({
            deviceNodes: [
                trackId === 'track-a'
                    ? { deviceId: 'ferm-a', fermenterControls: { noteOff: note_off_a } }
                    : { deviceId: 'ferm-b', fermenterControls: { noteOff: note_off_b } },
            ],
        }));
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            channel: 1,
            note: 60,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
            fermenterDeviceId: 'ferm-a',
        });
        activeNotes.set(createWebMidiNoteKey(2, 60), {
            channel: 2,
            note: 60,
            trackId: 'track-b',
            instrumentTrackId: 'track-b',
            startTime: 0,
            startBeat: 0,
            fermenterDeviceId: 'ferm-b',
        });

        await fn(1, 60);
        await fn(2, 60);

        // Each release is narrowed to its own member channel, so the two
        // same-pitch notes cannot silence one another (audit MD-2).
        expect(note_off_a).toHaveBeenCalledWith(60, LIVE_DISPATCH_FRAME, 1);
        expect(note_off_b).toHaveBeenCalledWith(60, LIVE_DISPATCH_FRAME, 2);
        expect(activeNotes.size).toBe(0);
    });

    it('clears the matching channel identity even when MPE was disabled before release', async () => {
        const fn = handleWebMidiNoteOff._factory(make_dependencies());
        const noteKey = createWebMidiNoteKey(3, 60);
        activeNotes.set(noteKey, {
            channel: 3,
            note: 60,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(3, noteKey);

        await fn(3, 60);

        expect(channelToNote.has(3)).toBe(false);
    });
    /// Regression (M-143): played velocity was discarded — every recorded
    /// note was written with velocity 100.
    it('records the played velocity instead of hardcoded 100', async () => {
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 87 }));
        const fn = handleWebMidiNoteOff._factory(make_dependencies({ createMidiNote: create_midi_note }));
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 87,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
        });

        await fn(0, 60, 0);

        expect(create_midi_note).toHaveBeenCalledWith(60, 4, 2, 87);
    });

    /// Regression (M-143): the recorded start beat was written
    /// timeline-absolute into the clip-relative store, so overdubbing into
    /// a clip not starting at beat 0 placed notes clip.startBeat late.
    it('stores recorded notes relative to the recording clip start', async () => {
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 2, duration: 2, velocity: 100 }));
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: create_midi_note,
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            armed: true,
                            devices: [],
                            clips: [{ id: 'clip-1', type: 'midi', startBeat: 8, endBeat: 16 }],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 10, // timeline-absolute playhead beat at note-on
        });

        await fn(0, 60, 0);

        expect(create_midi_note).toHaveBeenCalledWith(60, 2, 2, 100);
    });

    it('overdubs onto the later clip when the playhead sits on the seam between two clips', async () => {
        // Two abutting clips share beat 8. An inclusive end bound makes both
        // ranges match, so `find` returns whichever is first in array order —
        // here the clip that has already ended.
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: { id: string } }) => void>();
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 0, duration: 2, velocity: 100 }));
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: create_midi_note,
                appendRecordedMidiNote: append_recorded_midi_note,
                getTransportStoreValue: () => ({
                    isRecording: true,
                    overdubEnabled: true,
                    isLooping: false,
                    tempo: 120,
                }),
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            armed: true,
                            devices: [],
                            clips: [
                                { id: 'clip-early', type: 'midi', startBeat: 0, endBeat: 8 },
                                { id: 'clip-late', type: 'midi', startBeat: 8, endBeat: 16 },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                playheadPositionRef: { current: 8 },
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 8, // timeline-absolute playhead beat at note-on
        });

        await fn(0, 60, 0);

        expect(append_recorded_midi_note).toHaveBeenCalledWith(expect.objectContaining({ clipId: 'clip-late' }));
        // Clip-relative origin follows the resolved clip: beat 8 minus the
        // late clip's start (0), not minus the early clip's start (8).
        expect(create_midi_note).toHaveBeenCalledWith(60, 0, expect.any(Number), 100);
    });

    // The clip-relative store cannot hold a negative beat, so with the media
    // origin sitting exactly on the clip start every note played inside the
    // round-trip window clamps to 0 and loses its compensation — silently, and
    // unrecoverably. A clip that carries a media lead-in in `midiOffsetBeats`
    // puts the origin earlier than its start beat, which is what makes the
    // compensation representable. Punch recording creates exactly such a clip.
    it('keeps input-latency compensation for a note played inside a clip media lead-in', async () => {
        // 0.005 + 0.015 context + 0.010 track = 0.030 s; at 120 bpm, 0.06 beats.
        audio_clock.baseLatency = 0.005;
        audio_clock.outputLatency = 0.015;
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }));
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: create_midi_note,
                getCompensationDelay: () => 0.01,
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            armed: true,
                            devices: [],
                            clips: [
                                {
                                    id: 'clip-punch',
                                    type: 'midi',
                                    startBeat: 16,
                                    endBeat: 24,
                                    midiOffsetBeats: 0.06,
                                },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
                playheadPositionRef: { current: 16.03 },
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            // Struck half a compensation window past the clip start.
            startBeat: 16.03,
        });

        await fn(0, 60, 0);

        // Media origin 16 - 0.06 = 15.94, so 16.03 - 0.06 - 15.94 = 0.03. Without
        // the lead-in the same strike resolves to -0.03 and clamps to 0.
        expect(create_midi_note).toHaveBeenCalledWith(60, expect.closeTo(0.03, 6), expect.any(Number), 100);
    });

    it('records MPE expression (pressure, slide, pitchBend) onto the captured note', async () => {
        mpe_enabled.value = true;
        const captured: Array<{ note: Record<string, unknown> }> = [];
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 80 }));
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: Record<string, unknown> }) => void>(
            (input) => {
                captured.push({ note: input.note });
            }
        );
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({ createMidiNote: create_midi_note, appendRecordedMidiNote: append_recorded_midi_note })
        );
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            channel: 1,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
            pressure: 42,
            slide: 30,
            pitchBend: -100,
        });

        await fn(1, 60, 0);

        expect(captured[0]?.note.pressure).toBe(42);
        expect(captured[0]?.note.slide).toBe(30);
        expect(captured[0]?.note.pitchBend).toBe(-100);
    });

    // audit MD-8, review round 1 — the wire delta alone has no depth. Without
    // the range beside it, playback re-interprets every recorded bend at the
    // MPE default: perform on a controller set to ±12 and it plays back four
    // times deeper than it sounded.
    it('records the bend range the note was performed under', async () => {
        mpe_enabled.value = true;
        const captured: Array<{ note: Record<string, unknown> }> = [];
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 80 }));
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: Record<string, unknown> }) => void>(
            (input) => {
                captured.push({ note: input.note });
            }
        );
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({ createMidiNote: create_midi_note, appendRecordedMidiNote: append_recorded_midi_note })
        );
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            channel: 1,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
            pitchBend: -4096,
            pitchBendRangeSemitones: 12,
        });

        await fn(1, 60, 0);

        expect(captured[0]?.note.pitchBendRangeSemitones).toBe(12);
    });

    it('leaves the range absent when the note carries no bend at all', async () => {
        mpe_enabled.value = true;
        const captured: Array<{ note: Record<string, unknown> }> = [];
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 80 }));
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: Record<string, unknown> }) => void>(
            (input) => {
                captured.push({ note: input.note });
            }
        );
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({ createMidiNote: create_midi_note, appendRecordedMidiNote: append_recorded_midi_note })
        );
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            channel: 1,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
            pressure: 42,
        });

        await fn(1, 60, 0);

        expect(captured[0]?.note.pitchBendRangeSemitones).toBeUndefined();
    });

    it('does not attach MPE expression when MPE is disabled', async () => {
        mpe_enabled.value = false;
        const captured: Array<{ note: Record<string, unknown> }> = [];
        const create_midi_note = vi.fn(() => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 80 }));
        const append_recorded_midi_note = vi.fn<(input: { clipId: string; note: Record<string, unknown> }) => void>(
            (input) => {
                captured.push({ note: input.note });
            }
        );
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({ createMidiNote: create_midi_note, appendRecordedMidiNote: append_recorded_midi_note })
        );
        // Even though the live note carried expression, MPE is off so the recorded note must
        // carry only pitch/start/duration/velocity.
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
            pressure: 42,
            slide: 30,
            pitchBend: -100,
        });

        await fn(0, 60, 0);

        expect(captured[0]?.note.pressure).toBeUndefined();
        expect(captured[0]?.note.slide).toBeUndefined();
        expect(captured[0]?.note.pitchBend).toBeUndefined();
    });

    it.each([false, true])('keeps the channel the note sounded on (MPE %s)', async (mpe) => {
        // Stored playback bends a note only by its own channel's recorded wheel, as the live input does.
        mpe_enabled.value = mpe;
        const captured: Record<string, unknown>[] = [];
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: () => ({ id: 'n', pitch: 60, startBeat: 4, duration: 2, velocity: 80 }),
                appendRecordedMidiNote: (input: { note: Record<string, unknown> }) => {
                    captured.push(input.note);
                },
            })
        );
        activeNotes.set(createWebMidiNoteKey(5, 60), {
            channel: 5,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
        });

        await fn(5, 60, 0);

        expect(captured[0]?.channel).toBe(5);
    });

    it('skips recording when no clip is found for the armed track', async () => {
        const create_midi_note = vi.fn();
        const append_recorded_midi_note = vi.fn();
        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                createMidiNote: create_midi_note,
                appendRecordedMidiNote: append_recorded_midi_note,
                getTrackStoreState: () => ({
                    // Track is armed and transport is recording, but it has no midi clips.
                    tracks: [{ id: 'track-1', armed: true, devices: [], clips: [] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 80,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 1,
            startBeat: 4,
        });

        await fn(0, 60, 0);

        expect(create_midi_note).not.toHaveBeenCalled();
        expect(append_recorded_midi_note).not.toHaveBeenCalled();
    });

    it('should record the played note length rather than the handler-run interval', async () => {
        const recorded = { id: 'note-1', pitch: 60, startBeat: 4, duration: 1, velocity: 100 };
        const create_midi_note = vi.fn<
            (pitch: number, startBeat: number, duration: number, velocity: number) => typeof recorded
        >(() => recorded);
        const fn = handleWebMidiNoteOff._factory(make_dependencies({ createMidiNote: create_midi_note }));
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            // Arrival instant of the note-on, on the audio clock.
            startTime: 2,
            startBeat: 4,
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
        });
        const performance_now = vi.spyOn(performance, 'now');

        // The key was released exactly 0.5 s after it was pressed, but the
        // note-off handler only ran 20 ms later. Wall-clock at handler-run time
        // would inflate the recorded length to 0.52 s / 1.04 beats (audit MD-1).
        audio_clock.currentTime = 2.52;
        performance_now.mockReturnValue(5020);
        await fn(0, 60, 0, 5000);

        expect(create_midi_note).toHaveBeenCalledTimes(1);
        // 0.5 s at 120 bpm is exactly one beat.
        expect(create_midi_note.mock.calls[0]![2]).toBeCloseTo(1, 9);

        performance_now.mockRestore();
    });

    describe('native-carried instrument', () => {
        it('releases a natively voiced note on the device that voiced it', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const fn = handleWebMidiNoteOff._factory(
                make_dependencies({
                    getTransportStoreValue: () => ({ isRecording: false }),
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                })
            );
            activeNotes.set(createWebMidiNoteKey(3, 62), {
                channel: 5,
                note: 62,
                trackId: 'track-1',
                instrumentTrackId: 'track-1',
                startTime: 0,
                startBeat: 0,
                nativeDeviceId: 'plug-1',
            });

            await fn(3, 62);

            expect(send_native_live_midi_note).toHaveBeenCalledTimes(1);
            expect(send_native_live_midi_note).toHaveBeenCalledWith({
                trackId: 'track-1',
                deviceId: 'plug-1',
                note: 62,
                velocity: 0,
                channel: 5,
                isNoteOn: false,
            });
        });

        it('sends nothing native for a note Web Audio voiced', async () => {
            const send_native_live_midi_note = vi.fn(async () => true);
            const fn = handleWebMidiNoteOff._factory(
                make_dependencies({
                    getTransportStoreValue: () => ({ isRecording: false }),
                    sendNativeLiveMidiNote: send_native_live_midi_note,
                })
            );
            activeNotes.set(createWebMidiNoteKey(3, 62), {
                channel: 3,
                note: 62,
                trackId: 'track-1',
                instrumentTrackId: 'track-1',
                startTime: 0,
                startBeat: 0,
            });

            await fn(3, 62);

            expect(send_native_live_midi_note).not.toHaveBeenCalled();
        });
    });

    // A note Yeast first emits at the key-up's own block reaches the track's
    // receiving instrument, the first in chain order, as the key itself does.
    describe('a generated note in the release block', () => {
        function instrument_strip() {
            const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
            const levain = { type: 'levain', deviceId: 'lev-1', levainControls: voice() };
            const toaster = { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() };
            get_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [levain, toaster] });
            return { levain, toaster };
        }

        /** The release block answers with one generated note-on. */
        const release_block_note_on = (note: number) => async (): Promise<RealtimeMidiEvent[]> => [
            {
                timeSamples: 96_480,
                noteInstanceId: 'arp-1:generated:1',
                kind: { type: 'noteOn', channel: 0, note, velocity: 100 },
            },
        ];

        function hold_through_yeast(trackId: string, instrumentTrackId: string): void {
            activeNotes.set(createWebMidiNoteKey(0, 60), {
                channel: 0,
                note: 60,
                trackId,
                instrumentTrackId,
                startTime: 0,
                startBeat: 0,
                yeastDeviceId: 'y',
            });
        }

        function single_track(devices: Array<Record<string, unknown>>) {
            return () => ({ tracks: [{ id: 'track-1', devices }], selectedTrackId: 'track-1' });
        }

        it('voices it on a drum kit ahead of a levain, never on the levain', async () => {
            const nodes = instrument_strip();
            const schedule_drum_kit_note = vi.fn();
            const fn = handleWebMidiNoteOff._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'kit-1', type: 'builtin-drum-kit', parameterValues: { kit: 0, gain: 0.6 } },
                        { id: 'lev-1', type: 'levain' },
                        { id: 'y', type: 'yeast' },
                    ]),
                    getTransportStoreValue: () => ({ isRecording: false }),
                    processRealtimeMidiInput: release_block_note_on(67),
                    getDrumKitDefByIndex: (index: number) => ({ id: `kit-def-${index}` }),
                    scheduleDrumKitNote: schedule_drum_kit_note,
                })
            );
            hold_through_yeast('track-1', 'track-1');

            await fn(0, 60);

            expect(schedule_drum_kit_note).toHaveBeenCalledExactlyOnceWith(
                audio_clock,
                expect.anything(),
                { id: 'kit-def-0' },
                67,
                96_480 / 48_000,
                100,
                1,
                // The legacy gain is inert: the kit plays at unity, as it did before.
                1
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        it('keys it on a Faust instrument ahead of a levain, never on the levain', async () => {
            faust_instrument_types.value = new Set(['faust-epiano']);
            schedule_device_key_on.mockClear();
            const nodes = instrument_strip();
            const fn = handleWebMidiNoteOff._factory(
                make_dependencies({
                    getTrackStoreState: single_track([
                        { id: 'faust-1', type: 'faust-epiano' },
                        { id: 'lev-1', type: 'levain' },
                        { id: 'y', type: 'yeast' },
                    ]),
                    getTransportStoreValue: () => ({ isRecording: false }),
                    processRealtimeMidiInput: release_block_note_on(67),
                })
            );
            hold_through_yeast('track-1', 'track-1');

            try {
                await fn(0, 60);
            } finally {
                faust_instrument_types.value = new Set();
            }

            expect(schedule_device_key_on).toHaveBeenCalledExactlyOnceWith(
                'track-1',
                'faust-1',
                67,
                100,
                96_480 / 48_000
            );
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });

        // A Toaster child's key is a pad of its parent's kit, whatever sits
        // ahead of the Toaster in the parent's chain.
        it('voices it on a Toaster child’s pad, never on the instrument ahead of the Toaster', async () => {
            const nodes = instrument_strip();
            const fn = handleWebMidiNoteOff._factory(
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
                    getTransportStoreValue: () => ({ isRecording: false }),
                    processRealtimeMidiInput: release_block_note_on(62),
                })
            );
            hold_through_yeast('child-1', 'parent');

            await fn(0, 60);

            expect(nodes.toaster.toasterControls.noteOn).toHaveBeenCalledExactlyOnceWith(1, 100, 62, 96_480);
            expect(nodes.levain.levainControls.noteOn).not.toHaveBeenCalled();
        });
    });
});

describe('handleWebMidiNoteOff recording held MPE expression', () => {
    type RecordedNote = {
        pitch?: number;
        startBeat?: number;
        pressure?: number;
        slide?: number;
        pitchBend?: number;
        pitchBendRangeSemitones?: number;
        duration: number;
        expression?: Record<string, Array<{ offsetBeats: number; value: number }>>;
    };

    const MEMBER_CHANNEL = 1;
    const PITCH = 60;

    let recorded: RecordedNote[];
    let noteOff: (channel: number, note: number, velocity?: number, timeStamp?: { audioTime: number }) => Promise<void>;
    let pitchBend: (channel: number, lsb: number, msb: number, timeStamp?: { audioTime: number }) => void;
    let controlChange: (channel: number, cc: number, value: number, timeStamp?: { audioTime: number }) => void;

    function recordingDependencies(transport: { isRecording: boolean }, armed: boolean) {
        return make_dependencies({
            getTrackStoreState: () => ({
                tracks: [
                    {
                        id: 'track-1',
                        armed,
                        devices: [],
                        clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 8 }],
                    },
                ],
                selectedTrackId: 'track-1',
            }),
            getTransportStoreValue: () => ({ ...transport, overdubEnabled: false, isLooping: false, tempo: 120 }),
            playheadPositionRef: { current: 0 },
            createMidiNote: (pitch: number, startBeat: number, duration: number, velocity: number) => ({
                id: 'recorded',
                pitch,
                startBeat,
                duration,
                velocity,
            }),
            appendRecordedMidiNote: ({ note }: { note: RecordedNote }) => {
                recorded.push(note);
            },
            getMidiLearnState: () => null,
            applyMidiMappings: () => {},
            getSynthParamsForTrack: () => ({ detune: 0, release: 0.3 }),
        });
    }

    function holdNote(
        initial: { pressure?: number; slide?: number; pitchBend?: number; pitchBendRangeSemitones?: number } = {}
    ): void {
        const key = createWebMidiNoteKey(MEMBER_CHANNEL, PITCH);
        activeNotes.set(key, {
            channel: MEMBER_CHANNEL,
            note: PITCH,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            startTime: 0,
            startBeat: 0,
            ...initial,
        });
        channelToNote.set(MEMBER_CHANNEL, key);
    }

    /** Moves the harness clock, so a message with no timestamp arrives at `seconds`. */
    function at(seconds: number): void {
        audio_clock.currentTime = seconds;
    }

    function setUp(transport = { isRecording: true }, armed = true): void {
        const dependencies = recordingDependencies(transport, armed);
        noteOff = handleWebMidiNoteOff._factory(dependencies);
        pitchBend = handleWebMidiPitchBend._factory(dependencies);
        controlChange = handleWebMidiCC._factory(dependencies);
    }

    function makeNoteOn(priorRelease: typeof noteOff = noteOff) {
        return handleWebMidiNoteOn._factory({
            ...recordingDependencies({ isRecording: true }, true),
            handleWebMidiNoteOff: priorRelease,
            stepRecordNoteOn: () => {},
            scheduleNote: () => null,
            scheduleKitNote: () => null,
            getDrumKitByIndex: () => null,
            getDrumKitDefByIndex: () => null,
            scheduleDrumKitNote: () => {},
        });
    }

    /** Bend as the wire sends it: a signed delta from centre split into its 7-bit halves. */
    function sendBend(delta: number): void {
        const raw = delta + 8192;
        pitchBend(MEMBER_CHANNEL, raw & 0x7f, raw >> 7);
    }

    function setBendRange(semitones: number): void {
        controlChange(MEMBER_CHANNEL, 101, 0);
        controlChange(MEMBER_CHANNEL, 100, 0);
        controlChange(MEMBER_CHANNEL, 6, semitones);
    }

    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
        resetChannelControllerState();
        mpe_enabled.value = true;
        audio_clock.currentTime = 0;
        audio_clock.baseLatency = 0;
        audio_clock.outputLatency = 0;
        recorded = [];
        setUp();
    });

    it('keeps direct member gestures at their admitted onset and offsets while predecessor release waits', async () => {
        at(0.9);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 10, { audioTime: 0.9 });
        controlChange(MEMBER_CHANNEL, 74, 20, { audioTime: 0.9 });
        pitchBend(MEMBER_CHANNEL, 0, 72, { audioTime: 0.9 });
        holdNote();
        let finishPredecessor!: () => void;
        const predecessor = new Promise<void>((resolve) => {
            finishPredecessor = resolve;
        });
        const noteOn = makeNoteOn(async (channel, pitch) => {
            activeNotes.delete(createWebMidiNoteKey(channel, pitch));
            channelToNote.delete(channel);
            await predecessor;
        });

        at(1);
        const pending = noteOn(MEMBER_CHANNEL, 62, 100, { audioTime: 1, recordingBeat: 2 });
        at(1.25);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 80, { audioTime: 1.25 });
        controlChange(MEMBER_CHANNEL, 74, 90, { audioTime: 1.25 });
        pitchBend(MEMBER_CHANNEL, 0, 96, { audioTime: 1.25 });
        at(3.1);
        finishPredecessor();
        await pending;
        at(4);
        await noteOff(MEMBER_CHANNEL, 62, 0, { audioTime: 4 });

        expect(recorded[0]).toMatchObject({
            startBeat: 2,
            pressure: 10,
            slide: 20,
            pitchBend: 1024,
            expression: {
                pressure: [{ offsetBeats: 0.5, value: 80 }],
                slide: [{ offsetBeats: 0.5, value: 90 }],
                pitchBend: [{ offsetBeats: 0.5, value: 4096 }],
            },
        });
    });

    it('keeps a direct member bend-range change at its admitted offset while predecessor release waits', async () => {
        setBendRange(12);
        at(0.9);
        pitchBend(MEMBER_CHANNEL, 0, 96, { audioTime: 0.9 });
        holdNote();
        let finishPredecessor!: () => void;
        const predecessor = new Promise<void>((resolve) => {
            finishPredecessor = resolve;
        });
        const noteOn = makeNoteOn(async (channel, pitch) => {
            activeNotes.delete(createWebMidiNoteKey(channel, pitch));
            channelToNote.delete(channel);
            await predecessor;
        });

        at(1);
        const pending = noteOn(MEMBER_CHANNEL, 62, 100, { audioTime: 1, recordingBeat: 2 });
        at(1.25);
        setBendRange(48);
        at(3.1);
        finishPredecessor();
        await pending;
        at(4);
        await noteOff(MEMBER_CHANNEL, 62, 0, { audioTime: 4 });

        expect(recorded[0]).toMatchObject({
            pitchBend: 1024,
            pitchBendRangeSemitones: 48,
            expression: { pitchBend: [{ offsetBeats: 0.5, value: 4096 }] },
        });
    });

    it('cancels a direct member admission when input resets during predecessor release', async () => {
        at(0.9);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 10, { audioTime: 0.9 });
        holdNote();
        let finishPredecessor!: () => void;
        const predecessor = new Promise<void>((resolve) => {
            finishPredecessor = resolve;
        });
        const noteOn = makeNoteOn(async (channel, pitch) => {
            activeNotes.delete(createWebMidiNoteKey(channel, pitch));
            channelToNote.delete(channel);
            await predecessor;
        });
        at(1);
        const pending = noteOn(MEMBER_CHANNEL, 62, 100, { audioTime: 1, recordingBeat: 2 });
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 80, { audioTime: 1.25 });
        resetChannelControllerState();
        finishPredecessor();
        await pending;

        expect(activeNotes.has(createWebMidiNoteKey(MEMBER_CHANNEL, 62))).toBe(false);
        expect(recorded).toEqual([]);
        const fresh = makeNoteOn();
        await fresh(MEMBER_CHANNEL, 64, 100, { audioTime: 4, recordingBeat: 8 });
        expect(activeNotes.get(createWebMidiNoteKey(MEMBER_CHANNEL, 64))?.pressure).toBeUndefined();
    });

    it.each([0, 0.01])('records expression already on the member channel %s seconds before note-on', async (lead) => {
        const noteOn = makeNoteOn();
        setBendRange(12);
        at(1 - lead);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 20);
        controlChange(MEMBER_CHANNEL, 74, 30);
        sendBend(4096);

        at(1);
        await noteOn(MEMBER_CHANNEL, PITCH, 100);
        at(1.25);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 60);
        controlChange(MEMBER_CHANNEL, 74, 70);
        sendBend(2048);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]).toMatchObject({
            pressure: 20,
            slide: 30,
            pitchBend: 4096,
            pitchBendRangeSemitones: 12,
            expression: {
                pressure: [{ offsetBeats: 0.5, value: 60 }],
                slide: [{ offsetBeats: 0.5, value: 70 }],
                pitchBend: [{ offsetBeats: 0.5, value: 2048 }],
            },
        });
    });

    it('treats expression delivered after note-on at the same timestamp as the note-on scalar', async () => {
        const noteOn = makeNoteOn();
        setBendRange(12);
        at(1);
        await noteOn(MEMBER_CHANNEL, PITCH, 100);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 20);
        controlChange(MEMBER_CHANNEL, 74, 30);
        sendBend(4096);
        at(1.25);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 60);
        controlChange(MEMBER_CHANNEL, 74, 70);
        sendBend(2048);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]).toMatchObject({
            pressure: 20,
            slide: 30,
            pitchBend: 4096,
            pitchBendRangeSemitones: 12,
            expression: {
                pressure: [{ offsetBeats: 0.5, value: 60 }],
                slide: [{ offsetBeats: 0.5, value: 70 }],
                pitchBend: [{ offsetBeats: 0.5, value: 2048 }],
            },
        });
    });

    it('uses the bend range in force at note-on after a pre-note range change', async () => {
        at(0.9);
        sendBend(4096);
        setBendRange(12);
        at(1);
        await makeNoteOn()(MEMBER_CHANNEL, PITCH, 100);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]?.pitchBend).toBe(4096);
        expect(recorded[0]?.pitchBendRangeSemitones).toBe(12);
    });

    it('uses the latest member value when the channel is assigned to another note', async () => {
        const noteOn = makeNoteOn();
        at(0);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 20);
        await noteOn(MEMBER_CHANNEL, PITCH, 100);
        at(0.5);
        await noteOff(MEMBER_CHANNEL, PITCH);

        at(0.9);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 35);
        at(1);
        await noteOn(MEMBER_CHANNEL, PITCH, 100);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[1]?.pressure).toBe(35);
        expect(recorded[1]?.expression).toBeUndefined();
    });

    it('does not seed a note from another member channel or invent absent expression', async () => {
        at(0.9);
        handleWebMidiChannelPressure(2, 90);
        controlChange(2, 74, 80);
        pitchBend(2, 0, 96);

        at(1);
        await makeNoteOn()(MEMBER_CHANNEL, PITCH, 100);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]?.pressure).toBeUndefined();
        expect(recorded[0]?.slide).toBeUndefined();
        expect(recorded[0]?.pitchBend).toBeUndefined();
        expect(recorded[0]?.expression).toBeUndefined();
    });

    it('does not seed a member note from disabled-MPE or master-channel traffic', async () => {
        at(0.9);
        mpe_enabled.value = false;
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 90);
        controlChange(MEMBER_CHANNEL, 74, 80);
        sendBend(4096);
        mpe_enabled.value = true;
        handleWebMidiChannelPressure(0, 91);
        controlChange(0, 74, 81);
        pitchBend(0, 0, 96);

        at(1);
        await makeNoteOn()(MEMBER_CHANNEL, PITCH, 100);
        at(2);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]?.pressure).toBeUndefined();
        expect(recorded[0]?.slide).toBeUndefined();
        expect(recorded[0]?.pitchBend).toBeUndefined();
    });

    it('stores a pressure swell as the note-on value plus a curve of the later changes', async () => {
        holdNote({ pressure: 10 });
        at(0.5);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 90);
        at(0.9);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 20);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded).toHaveLength(1);
        expect(recorded[0]?.duration).toBe(2);
        expect(recorded[0]?.pressure).toBe(10);
        expect(recorded[0]?.expression?.pressure).toEqual([
            { offsetBeats: 1, value: 90 },
            { offsetBeats: 1.8, value: 20 },
        ]);
    });

    it('stores a member-channel bend curve with no scalar when no bend preceded note-on', async () => {
        holdNote();
        at(0.25);
        sendBend(4096);
        at(0.75);
        sendBend(0);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded[0]).not.toHaveProperty('pitchBend');
        expect(recorded[0]?.expression?.pitchBend).toEqual([
            { offsetBeats: 0.5, value: 4096 },
            { offsetBeats: 1.5, value: 0 },
        ]);
        expect(recorded[0]?.pitchBendRangeSemitones).toBe(48);
    });

    it('keeps the bend in effect at note-on as the scalar', async () => {
        holdNote({ pitchBend: -2048, pitchBendRangeSemitones: 48 });
        at(0.25);
        sendBend(4096);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded[0]?.pitchBend).toBe(-2048);
        expect(recorded[0]?.expression?.pitchBend).toEqual([{ offsetBeats: 0.5, value: 4096 }]);
    });

    it('keeps the performed depth of each bend when RPN 0 grows during a held note', async () => {
        setBendRange(12);
        holdNote({ pitchBend: 4096, pitchBendRangeSemitones: 12 });
        at(0.25);
        sendBend(4096);
        at(0.75);
        setBendRange(48);
        sendBend(2048);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]?.pitchBendRangeSemitones).toBe(48);
        expect(recorded[0]?.pitchBend).toBe(1024); // 6 semitones at the stored range
        expect(recorded[0]?.expression?.pitchBend).toEqual([
            { offsetBeats: 1.5, value: 2048 }, // 12 semitones
        ]);
    });

    it('records a held bend changing depth when RPN 0 shrinks or reaches zero', async () => {
        setBendRange(48);
        holdNote();
        at(0.25);
        sendBend(2048);
        at(0.5);
        setBendRange(12);
        at(0.75);
        setBendRange(0);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH);

        expect(recorded[0]?.pitchBendRangeSemitones).toBe(48);
        expect(recorded[0]?.expression?.pitchBend).toEqual([
            { offsetBeats: 0.5, value: 2048 },
            { offsetBeats: 1, value: 512 },
            { offsetBeats: 1.5, value: 0 },
        ]);
    });

    it('stores a CC74 slide change as one slide point', async () => {
        holdNote();
        at(0.5);
        controlChange(MEMBER_CHANNEL, 74, 64);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded[0]?.expression?.slide).toEqual([{ offsetBeats: 1, value: 64 }]);
    });

    it('stores a repeated pressure value once', async () => {
        holdNote({ pressure: 10 });
        at(0.25);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 70);
        at(0.5);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 70);
        at(0.75);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 70);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded[0]?.expression?.pressure).toEqual([{ offsetBeats: 0.5, value: 70 }]);
    });

    it('treats a pressure message at note-on as the note-on value', async () => {
        holdNote({ pressure: 10 });
        at(0);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 30);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded[0]?.pressure).toBe(30);
        expect(recorded[0]).not.toHaveProperty('expression');
    });

    it.each([
        ['not recording', { isRecording: false }, true],
        ['recording on an unarmed track', { isRecording: true }, false],
    ])('stores nothing when %s', async (_case, transport, armed) => {
        setUp(transport, armed);
        holdNote({ pressure: 10 });
        at(0.5);
        handleWebMidiChannelPressure(MEMBER_CHANNEL, 90);
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        expect(recorded).toEqual([]);
    });

    it('bounds a long pressure stream to 4096 points, keeping the first and the last', async () => {
        holdNote({ pressure: 0 });
        const changes = 5000;
        for (let index = 1; index <= changes; index += 1) {
            at(index / (changes + 1));
            handleWebMidiChannelPressure(MEMBER_CHANNEL, index % 2 === 0 ? 20 : 90);
        }
        at(1);
        await noteOff(MEMBER_CHANNEL, PITCH, 0);

        // Seconds to beats at 120 BPM, the conversion the note's duration uses.
        const beatsAt = (seconds: number): number => (seconds * 120) / 60;
        const curve = recorded[0]?.expression?.pressure ?? [];
        expect(curve.length).toBeLessThanOrEqual(4096);
        expect(curve[0]).toEqual({ offsetBeats: beatsAt(1 / (changes + 1)), value: 90 });
        expect(curve.at(-1)).toEqual({ offsetBeats: beatsAt(changes / (changes + 1)), value: 20 });
    });

    it('records admission beat and queued member gestures through delayed same-member retrigger', async () => {
        const previousTransport = transportStore.value;
        let nativeBeat = 2;
        transportStore.set({ ...defaultTransportState, isPlaying: true, isRecording: true, playheadPosition: 7.95 });
        setGestureClockSource({
            getAudioTimeSeconds: () => audio_clock.currentTime,
            readNativeCursorBeats: () => nativeBeat,
        });
        let finishWorker!: () => void;
        const worker = new Promise<void>((resolve) => {
            finishWorker = resolve;
        });
        const deps = recordingDependencies({ isRecording: true }, true);
        const routedTrackState = () => ({
            tracks: [
                {
                    id: 'track-1',
                    armed: true,
                    devices: [{ id: 'yeast-1', type: 'yeast' }],
                    clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 8 }],
                },
            ],
            selectedTrackId: 'track-1',
        });
        const release = handleWebMidiNoteOff._factory({
            ...deps,
            getTrackStoreState: routedTrackState,
            processRealtimeMidiInput: async () => {
                await worker;
                return [];
            },
        });
        const noteOn = handleWebMidiNoteOn._factory({
            ...deps,
            handleWebMidiNoteOff: release,
            getTrackStoreState: routedTrackState,
            processRealtimeMidiInput: async () => [],
            stepRecordNoteOn: () => {},
            scheduleNote: () => null,
            scheduleKitNote: () => null,
            getDrumKitByIndex: () => null,
            getDrumKitDefByIndex: () => null,
            scheduleDrumKitNote: () => {},
        });
        vi.doMock('../handleWebMidiNoteOn', () => ({ handleWebMidiNoteOn: noteOn }));
        vi.doMock('../handleWebMidiNoteOff', () => ({ handleWebMidiNoteOff: release }));
        vi.doMock('../handleWebMidiCC', () => ({ handleWebMidiCC: controlChange }));
        vi.doMock('../handleWebMidiChannelPressure', () => ({ handleWebMidiChannelPressure }));
        vi.doMock('../handleWebMidiPitchBend', () => ({ handleWebMidiPitchBend: pitchBend }));
        const { handleWebMidiMessage } = await import('../handleWebMidiMessage');
        const clock = vi.spyOn(performance, 'now');
        const send = (bytes: number[], timeStamp: number): void => {
            void handleWebMidiMessage({ data: new Uint8Array(bytes), timeStamp });
        };

        try {
            const olderKey = createWebMidiNoteKey(MEMBER_CHANNEL, 65);
            activeNotes.set(olderKey, {
                channel: MEMBER_CHANNEL,
                note: 65,
                velocity: 90,
                trackId: 'track-1',
                instrumentTrackId: 'track-1',
                startTime: 0,
                startBeat: 0,
                yeastDeviceId: 'yeast-1',
            });
            channelToNote.set(MEMBER_CHANNEL, olderKey);
            at(1);
            playheadPositionRef.current = 2;
            clock.mockReturnValue(1000);
            send([0x91, PITCH, 100], 1000);
            at(1.25);
            clock.mockReturnValue(1250);
            send([0xd1, 80], 1250);
            send([0xb1, 74, 90], 1250);
            send([0xe1, 0, 96], 1250);
            at(2);
            clock.mockReturnValue(2000);
            send([0x81, PITCH, 0], 2000);
            expect(recorded).toHaveLength(0);
            at(3.1);
            playheadPositionRef.current = 6;
            nativeBeat = 6;
            clock.mockReturnValue(3100);
            finishWorker();
            await vi.waitFor(() => expect(recorded).toHaveLength(2));
            expect(recorded.find((note) => note.pitch === 60)).toMatchObject({
                startBeat: 2,
                duration: 2,
                expression: {
                    pressure: [{ offsetBeats: 0.5, value: 80 }],
                    slide: [{ offsetBeats: 0.5, value: 90 }],
                    pitchBend: [{ offsetBeats: 0.5, value: 4096 }],
                },
            });
        } finally {
            finishWorker();
            clock.mockRestore();
            playheadPositionRef.current = 0;
            transportStore.set(previousTransport);
            setGestureClockSource({
                getAudioTimeSeconds: () => audio_clock.currentTime,
                readNativeCursorBeats: () => null,
            });
        }
    });

    it('reads synth release params from instrumentTrackId and routes release through source-track Yeast', async () => {
        const getSynthParamsForTrack = vi.fn(() => ({ release: 0.25 }));
        const setTargetAtTime = vi.fn();
        const cancelScheduledValues = vi.fn();
        const stop = vi.fn();
        const oscKey = createWebMidiNoteKey(0, 60);
        activeNotes.set(oscKey, {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
            osc: {
                _env: { gain: { cancelScheduledValues, setTargetAtTime } },
                stop,
            } as never,
        });

        const fnOsc = handleWebMidiNoteOff._factory(
            make_dependencies({
                getSynthParamsForTrack,
                getTrackStoreState: () => ({
                    tracks: [
                        { id: 'track-1', kind: 'midi', midiOutputTrackId: 'dest-track', devices: [], clips: [] },
                        { id: 'dest-track', kind: 'midi', midiOutputTrackId: null, devices: [], clips: [] },
                    ],
                }),
            })
        );
        await fnOsc(0, 60, 64);

        expect(getSynthParamsForTrack).toHaveBeenCalledWith('dest-track');
        expect(stop).toHaveBeenCalled();

        const processRealtimeMidiInput = vi.fn(async () => []);
        const yeastKey = createWebMidiNoteKey(0, 62);
        activeNotes.set(yeastKey, {
            channel: 0,
            note: 62,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
        });

        const fnYeast = handleWebMidiNoteOff._factory(
            make_dependencies({
                processRealtimeMidiInput,
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            devices: [{ id: 'yeast-1', type: 'yeast', bypassed: false, parameterValues: {} }],
                            clips: [],
                        },
                        { id: 'dest-track', kind: 'midi', midiOutputTrackId: null, devices: [], clips: [] },
                    ],
                }),
            })
        );
        await fnYeast(0, 62, 64);

        expect(processRealtimeMidiInput).toHaveBeenCalledWith(
            expect.objectContaining({
                rackId: 'yeast-1',
                routeId: 'dest-track',
                trackId: 'dest-track',
                note: 62,
                isNoteOn: false,
            })
        );
    });

    it('preserves toasterChildPad null captured at note-on when release-block Yeast voices after track re-routing to a Toaster child', async () => {
        const voice = () => ({ ready: true, noteOn: vi.fn(), noteOff: vi.fn() });
        const levain = { type: 'levain', deviceId: 'lev-1', levainControls: voice() };
        const toaster = { type: 'toaster', deviceId: 'toaster-1', toasterControls: voice() };
        get_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [levain, toaster] });
        const processRealtimeMidiInput = vi.fn(async (): Promise<RealtimeMidiEvent[]> => [
            {
                timeSamples: 96_480,
                noteInstanceId: 'arp-1:generated:1',
                kind: { type: 'noteOn', channel: 0, note: 62, velocity: 100 },
            },
        ]);
        activeNotes.set(createWebMidiNoteKey(0, 60), {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'track-1',
            instrumentTrackId: 'dest-track',
            toasterChildPad: null,
            startTime: 0,
            startBeat: 0,
            yeastDeviceId: 'yeast-1',
            noteInstanceId: 'inst-1',
        });

        const fn = handleWebMidiNoteOff._factory(
            make_dependencies({
                processRealtimeMidiInput,
                getTransportStoreValue: () => ({ isRecording: false }),
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            kind: 'midi',
                            midiOutputTrackId: 'toaster-child',
                            devices: [{ id: 'yeast-1', type: 'yeast', bypassed: false, parameterValues: {} }],
                            clips: [],
                        },
                        {
                            id: 'dest-track',
                            kind: 'folder',
                            devices: [
                                { id: 'lev-1', type: 'levain', bypassed: false, parameterValues: {} },
                                { id: 'toaster-1', type: 'toaster', bypassed: false, parameterValues: {} },
                            ],
                            clips: [],
                        },
                        { id: 'toaster-child', kind: 'midi', parentId: 'dest-track', devices: [], clips: [] },
                    ],
                }),
            })
        );

        await fn(0, 60, 0);

        expect(levain.levainControls.noteOn).toHaveBeenCalledWith(62, 100, 96_480, 0);
        expect(toaster.toasterControls.noteOn).not.toHaveBeenCalled();
    });
});

describe('handleWebMidiNoteOff with a routed source withheld from voicing', () => {
    function routedTracks(withheldField: 'muted' | 'disabled', withheld: boolean) {
        return {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'midi',
                    midiOutputTrackId: 'dest-track',
                    armed: true,
                    devices: [],
                    clips: [{ id: 'clip-1', type: 'midi', startBeat: 0, endBeat: 8 }],
                    [withheldField]: withheld,
                },
                { id: 'dest-track', kind: 'midi', midiOutputTrackId: null, devices: [], clips: [] },
            ],
            selectedTrackId: 'track-1',
        };
    }

    it.each(['muted', 'disabled'] as const)(
        'still records an incoming routed note without voicing the destination while the source is %s',
        async (withheldField) => {
            activeNotes.clear();
            channelToNote.clear();
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            const scheduleNote = vi.fn(() => null);
            const appendRecordedMidiNote = vi.fn();
            const state = routedTracks(withheldField, true);
            const deps = make_dependencies({
                getTrackStoreState: () => state,
                getTransportStoreValue: () => ({
                    isRecording: true,
                    overdubEnabled: false,
                    isLooping: false,
                    tempo: 120,
                }),
                playheadPositionRef: { current: 0 },
                createMidiNote: (pitch: number, startBeat: number, duration: number, velocity: number) => ({
                    id: 'note-1',
                    pitch,
                    startBeat,
                    duration,
                    velocity,
                }),
                appendRecordedMidiNote,
            });
            const noteOff = handleWebMidiNoteOff._factory(deps);
            const noteOn = handleWebMidiNoteOn._factory({
                ...deps,
                handleWebMidiNoteOff: noteOff,
                stepRecordNoteOn: () => {},
                scheduleNote,
                scheduleKitNote: () => null,
                getDrumKitByIndex: () => null,
                getDrumKitDefByIndex: () => null,
                scheduleDrumKitNote: () => {},
            });

            await noteOn(0, 60, 100);
            await noteOff(0, 60, 0);

            expect(scheduleNote).not.toHaveBeenCalled();
            expect(appendRecordedMidiNote).toHaveBeenCalledTimes(1);
            expect(appendRecordedMidiNote).toHaveBeenCalledWith({
                clipId: 'clip-1',
                note: expect.objectContaining({ pitch: 60, velocity: 100 }),
            });
        }
    );

    it('records an incoming routed note and releases its key while the routed destination is disabled', async () => {
        activeNotes.clear();
        channelToNote.clear();
        ensure_track_strip.mockClear();
        ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
        const scheduleNote = vi.fn(() => null);
        const appendRecordedMidiNote = vi.fn();
        const state = routedTracks('muted', false);
        const disabledDestinationState = {
            ...state,
            tracks: state.tracks.map((track) => (track.id === 'dest-track' ? { ...track, disabled: true } : track)),
        };
        const deps = make_dependencies({
            getTrackStoreState: () => disabledDestinationState,
            getTransportStoreValue: () => ({
                isRecording: true,
                overdubEnabled: false,
                isLooping: false,
                tempo: 120,
            }),
            playheadPositionRef: { current: 0 },
            createMidiNote: (pitch: number, startBeat: number, duration: number, velocity: number) => ({
                id: 'note-1',
                pitch,
                startBeat,
                duration,
                velocity,
            }),
            appendRecordedMidiNote,
        });
        const noteOff = handleWebMidiNoteOff._factory(deps);
        const noteOn = handleWebMidiNoteOn._factory({
            ...deps,
            handleWebMidiNoteOff: noteOff,
            stepRecordNoteOn: () => {},
            scheduleNote,
            scheduleKitNote: () => null,
            getDrumKitByIndex: () => null,
            getDrumKitDefByIndex: () => null,
            scheduleDrumKitNote: () => {},
        });

        await noteOn(0, 60, 100);

        const key = createWebMidiNoteKey(0, 60);
        expect(activeNotes.has(key)).toBe(true);
        expect(activeNotes.get(key)?.instrumentTrackId).toBe('dest-track');
        expect(ensure_track_strip).not.toHaveBeenCalled();
        expect(scheduleNote).not.toHaveBeenCalled();

        await noteOff(0, 60, 0);

        expect(appendRecordedMidiNote).toHaveBeenCalledTimes(1);
        expect(appendRecordedMidiNote).toHaveBeenCalledWith({
            clipId: 'clip-1',
            note: expect.objectContaining({ pitch: 60, velocity: 100 }),
        });
        expect(activeNotes.size).toBe(0);
    });

    it.each(['muted', 'disabled'] as const)(
        'still releases the destination voice when its routed source becomes %s after note-on',
        async (withheldField) => {
            activeNotes.clear();
            channelToNote.clear();
            ensure_track_strip.mockReturnValue({ gainNode: {}, deviceNodes: [] });
            let withheld = false;
            const state = routedTracks(withheldField, withheld);
            const stop = vi.fn();
            const scheduleNote = vi.fn(() => ({ stop }) as never);
            const deps = make_dependencies({
                getTrackStoreState: () => ({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-1' ? { ...track, [withheldField]: withheld } : track
                    ),
                }),
                getTransportStoreValue: () => ({
                    isRecording: false,
                    overdubEnabled: false,
                    isLooping: false,
                    tempo: 120,
                }),
                getSynthParamsForTrack: () => ({ detune: 0, release: 0.3 }),
            });
            const noteOff = handleWebMidiNoteOff._factory(deps);
            const noteOn = handleWebMidiNoteOn._factory({
                ...deps,
                handleWebMidiNoteOff: noteOff,
                stepRecordNoteOn: () => {},
                scheduleNote,
                scheduleKitNote: () => null,
                getDrumKitByIndex: () => null,
                getDrumKitDefByIndex: () => null,
                scheduleDrumKitNote: () => {},
            });

            await noteOn(0, 60, 100);
            expect(scheduleNote).toHaveBeenCalledTimes(1);
            withheld = true;

            await noteOff(0, 60, 0);

            expect(stop).toHaveBeenCalledTimes(1);
            expect(activeNotes.size).toBe(0);
        }
    );
});
