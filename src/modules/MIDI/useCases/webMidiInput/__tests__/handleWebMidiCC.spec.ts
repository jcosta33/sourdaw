import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type releaseNativeLiveHolds, type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { channelControllerState } from '../../../repositories/webMidi/channelControllerState';
import { ingestChannelControlChange } from '../../../repositories/webMidi/ingestChannelControlChange';
import { recordedControllerTakeState } from '../../../repositories/webMidi/recordedControllerTakeState';
import { bufferRecordedMidiCC } from '../../recordedControllerTake/bufferRecordedMidiCC';
import { bufferRecordedMidiPitchBend } from '../../recordedControllerTake/bufferRecordedMidiPitchBend';

const mpe_enabled = vi.hoisted(() => ({ value: false }));
const target_track_id = vi.hoisted(() => ({ value: null as string | null }));
const set_track_gain = vi.hoisted(() => vi.fn());
const set_track_pan = vi.hoisted(() => vi.fn());
const get_track_strip = vi.hoisted(() => vi.fn());
const audio_clock = vi.hoisted(() => ({ currentTime: 2, sampleRate: 48000, baseLatency: 0, outputLatency: 0 }));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        isRecordingMidiInputExcluded: () => false,
        getRecordingMidiAdmission: () => undefined,
        retireRecordingMidiAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
    },
}));

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => mpe_enabled.value,
}));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

const apply_note_expression = vi.hoisted(() => vi.fn());

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    const engine_double = {
        context: audio_clock,
        getTrackStrip: get_track_strip,
        setTrackGain: set_track_gain,
        setTrackPan: set_track_pan,
    };
    return {
        ...actual,
        builtinSynthVoice: { read: vi.fn() },
        writeNativeBuiltinParameters: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        AudioEngineToken: engine_double,
        readAudioEngine: () => engine_double,
        applyNoteExpression: apply_note_expression,
        getDefaultBendRangeSemitones: () => 48,
        getCompensationDelay: () => 0,
        getMixLatencySeconds: () => 0,
        getFactoryDrumKitByIndex: () => null,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: async () => true,
        releaseNativeLiveHolds: async () => undefined,
        discardNativeLiveHoldReleases: async () => undefined,
        sendNativeLiveMidiControl: async () => true,
        sendNativeLiveMidiNote: async () => true,
    };
});

const { handleWebMidiCC } = await import('../handleWebMidiCC');
const { handleWebMidiNoteOff } = await import('../handleWebMidiNoteOff');
const { activeNotes, channelToNote } = await import('../../../repositories/webMidi/state');
const { resetChannelControllerState } = await import('../../../repositories/webMidi/resetChannelControllerState');
const { resetLiveInputDispatchFrameFloor } = await import('../../../services/liveInputDispatchFrameFloor');

type HandleWebMidiCCDependencies = Parameters<typeof handleWebMidiCC._factory>[0];

/**
 * Frame live expression lands on with the harness clock at 2 s / 48 kHz and no
 * event timestamp: the arrival frame plus the one-render-quantum scheduling
 * budget `resolveInputDispatchFrame` applies (audit MD-1).
 */
const LIVE_DISPATCH_FRAME = 96_128;

/** The native pedal route, recorded so a carried Grand Boule can be observed. */
const send_native_live_midi_control = vi.fn(async () => true);

/** One Grand Boule on the selected track, which is what the pedal specs need. */
const grand_boule_track_state = () => ({
    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
    selectedTrackId: 'track-1',
});

function make_dependencies(overrides: Partial<HandleWebMidiCCDependencies> = {}): HandleWebMidiCCDependencies {
    return {
        getMidiLearnState: () => ({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: false,
            learningTarget: null,
        }),
        completeMidiLearn: () => {},
        applyMidiMappings: () => {},
        getTrackStoreState: () => ({ tracks: [], selectedTrackId: null }),
        eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
        panicLiveNotes: () => {},
        isDeviceCarriedByNativeSession: () => false,
        takesCarriedNativeNotes: () => false,
        releaseNativeLiveHolds: async () => undefined,
        sendNativeLiveMidiControl: send_native_live_midi_control,
        getTransportStoreValue: () => ({ isRecording: false, overdubEnabled: false, isLooping: false, tempo: 120 }),
        getMixLatencySeconds: () => 0,
        bufferRecordedMidiCC,
        bufferRecordedMidiPitchBend,
        ...overrides,
    };
}

/** A Grand Boule node whose three pedal setters are all observable. */
function grand_boule_strip(controls: {
    setSustain: (value: number) => void;
    setSostenuto: (on: boolean) => void;
    setUnaCorda: (on: boolean) => void;
}) {
    return {
        deviceNodes: [
            {
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: { ready: true, ...controls },
            },
        ],
    };
}

describe('handleWebMidiCC', () => {
    beforeEach(() => {
        resetLiveInputDispatchFrameFloor();
        activeNotes.clear();
        channelToNote.clear();
        resetChannelControllerState();
        apply_note_expression.mockClear();
        mpe_enabled.value = false;
        target_track_id.value = null;
        set_track_gain.mockReset();
        set_track_pan.mockReset();
        get_track_strip.mockReset();
        send_native_live_midi_control.mockClear();
    });

    it('should complete MIDI learn and skip ordinary mapping while learning', () => {
        const complete_midi_learn = vi.fn<(channel: number, cc: number) => void>();
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getMidiLearnState: () => ({
                    mappingsSchemaVersion: 1,
                    mappings: [],
                    isLearning: true,
                    learningTarget: {
                        targetType: 'trackGain',
                        trackId: 'track-1',
                    },
                }),
                completeMidiLearn: complete_midi_learn,
                applyMidiMappings: apply_midi_mappings,
            })
        );

        fn(2, 74, 91);

        expect(complete_midi_learn).toHaveBeenCalledWith(2, 74);
        expect(apply_midi_mappings).not.toHaveBeenCalled();
    });

    it('should dispatch ordinary CC values to MIDI learn mappings when not learning', () => {
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                applyMidiMappings: apply_midi_mappings,
            })
        );

        fn(3, 7, 100);

        // Fourth argument is the resolved 0..1 position (MD-7); a 7-bit-only
        // controller resolves at 7-bit so it is still value/127.
        expect(apply_midi_mappings).toHaveBeenCalledWith(3, 7, 100, 100 / 127);
    });

    it('should store MPE slide on the active note for the matching channel', () => {
        mpe_enabled.value = true;
        const matchingKey = createWebMidiNoteKey(4, 60);
        const otherKey = createWebMidiNoteKey(5, 60);
        activeNotes.set(matchingKey, {
            channel: 4,
            note: 60,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
        });
        activeNotes.set(otherKey, {
            channel: 5,
            note: 60,
            trackId: 'track-b',
            instrumentTrackId: 'track-b',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(4, matchingKey);
        channelToNote.set(5, otherKey);
        const fn = handleWebMidiCC._factory(make_dependencies());

        fn(4, 74, 52);

        expect(activeNotes.get(matchingKey)?.slide).toBe(52);
        expect(activeNotes.get(otherKey)?.slide).toBeUndefined();
        // audit MD-2 — slide must also reach the instrument voice, addressed to
        // the matching note only.
        expect(apply_note_expression).toHaveBeenCalledTimes(1);
        expect(apply_note_expression).toHaveBeenCalledWith({
            trackId: 'track-a',
            note: 60,
            channel: 4,
            expression: { pitchBend: undefined, pressure: undefined, slide: 52 },
            sampleFrame: LIVE_DISPATCH_FRAME,
        });
    });

    it('preserves the active note’s pitchBendRangeSemitones when posting CC 74 slide', () => {
        mpe_enabled.value = true;
        const key = createWebMidiNoteKey(4, 60);
        activeNotes.set(key, {
            channel: 4,
            note: 60,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
            pitchBend: 4096,
            pitchBendRangeSemitones: 12,
        });
        channelToNote.set(4, key);
        const fn = handleWebMidiCC._factory(make_dependencies());

        fn(4, 74, 52);

        expect(apply_note_expression).toHaveBeenCalledWith({
            trackId: 'track-a',
            note: 60,
            channel: 4,
            expression: { pitchBend: 4096, pressure: undefined, slide: 52 },
            bendRangeSemitones: 12,
            sampleFrame: LIVE_DISPATCH_FRAME,
        });
    });

    it('forwards unlearned CC 7 and CC 10 to Levain without altering track gain or pan', () => {
        target_track_id.value = 'track-1';
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [{ type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } }],
        });

        fn(2, 7, 100);
        fn(2, 10, 64);

        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
        expect(handle_cc.mock.calls).toEqual([
            [7, 100, LIVE_DISPATCH_FRAME],
            [10, 64, LIVE_DISPATCH_FRAME],
        ]);
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'lev-1', controller: 7, value: 100, channel: 2 }],
            [{ trackId: 'track-1', deviceId: 'lev-1', controller: 10, value: 64, channel: 2 }],
        ]);
    });

    it('isolates learned CC 7, CC 10, and their 14-bit LSBs from track mixer and instruments', () => {
        target_track_id.value = 'track-1';
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const set_sustain = vi.fn<(value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                applyMidiMappings: apply_midi_mappings,
                getMidiLearnState: () => ({
                    mappingsSchemaVersion: 1,
                    mappings: [
                        {
                            id: 'mapping-cc7',
                            channel: 0,
                            cc: 7,
                            targetType: 'trackGain',
                            trackId: 'track-1',
                            minValue: 0,
                            maxValue: 1,
                        },
                        {
                            id: 'mapping-cc10',
                            channel: 0,
                            cc: 10,
                            targetType: 'trackPan',
                            trackId: 'track-1',
                            minValue: -50,
                            maxValue: 50,
                        },
                    ],
                    isLearning: false,
                    learningTarget: null,
                }),
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'gb-1', type: 'grand-boule' },
                                { id: 'lev-1', type: 'levain' },
                            ],
                        },
                    ],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        ready: true,
                        setSustain: set_sustain,
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                },
                { type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } },
            ],
        });

        fn(0, 7, 100);
        fn(0, 39, 43);
        fn(0, 10, 32);
        fn(0, 42, 5);

        expect(apply_midi_mappings.mock.calls).toEqual([
            [0, 7, 100, 100 / 127],
            [0, 7, 100, ((100 << 7) | 43) / 16383],
            [0, 10, 32, 32 / 127],
            [0, 10, 32, ((32 << 7) | 5) / 16383],
        ]);
        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
        expect(handle_cc).not.toHaveBeenCalled();
        expect(set_sustain).not.toHaveBeenCalled();
        expect(send_native_live_midi_control).not.toHaveBeenCalled();
    });

    it('isolates learned non-CC7 controllers from Grand Boule and Levain', () => {
        target_track_id.value = 'track-1';
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const set_sustain = vi.fn<(value: number, sampleFrame?: number) => void>();
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                applyMidiMappings: apply_midi_mappings,
                getMidiLearnState: () => ({
                    mappingsSchemaVersion: 1,
                    mappings: [
                        {
                            id: 'mapping-cc64',
                            channel: 0,
                            cc: 64,
                            targetType: 'trackGain',
                            trackId: 'track-1',
                            minValue: 0,
                            maxValue: 1,
                        },
                        {
                            id: 'mapping-cc11',
                            channel: 0,
                            cc: 11,
                            targetType: 'trackPan',
                            trackId: 'track-1',
                            minValue: -50,
                            maxValue: 50,
                        },
                    ],
                    isLearning: false,
                    learningTarget: null,
                }),
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'track-1',
                            devices: [
                                { id: 'gb-1', type: 'grand-boule' },
                                { id: 'lev-1', type: 'levain' },
                            ],
                        },
                    ],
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
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        ready: true,
                        setSustain: set_sustain,
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                },
                { type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } },
            ],
        });

        fn(0, 64, 127);
        fn(0, 11, 80);

        expect(apply_midi_mappings.mock.calls).toEqual([
            [0, 64, 127, 1],
            [0, 11, 80, 80 / 127],
        ]);
        expect(set_sustain).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
        expect(handle_cc).not.toHaveBeenCalled();
        expect(send_native_live_midi_control).not.toHaveBeenCalled();
    });

    it('still applies MIDI mappings but skips engine gain/pan when no target track is set', () => {
        target_track_id.value = null;
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number) => void>();
        const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

        fn(0, 7, 100);

        // Mappings are global (learn) and must run regardless of selection...
        expect(apply_midi_mappings).toHaveBeenCalledWith(0, 7, 100, 100 / 127);
        // ...but engine gain/pan require a selected target track.
        expect(set_track_gain).not.toHaveBeenCalled();
    });

    it('forwards sustain pedal CC 64 to a Grand Boule as a normalized 0..1 sustain', () => {
        target_track_id.value = 'track-1';
        const set_sustain = vi.fn<(value: number, sampleFrame?: number) => void>();
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const fn = handleWebMidiCC._factory(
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
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { ready: true, setSustain: set_sustain },
                },
            ],
        });

        fn(0, 64, 127);

        // Full sustain = 1.0.
        expect(set_sustain).toHaveBeenCalledWith(1, LIVE_DISPATCH_FRAME);
        expect(emitted).toContainEqual({
            type: 'midi.pedalCc',
            payload: { deviceId: 'gb-1', cc: 64, value: 1 },
        });
        // The route is told either way, because it is the route that decides
        // what a device with no native body yet does with the movement:
        // remember it, and press it onto the body the next play builds.
        expect(send_native_live_midi_control).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'gb-1',
            controller: 64,
            value: 127,
            channel: 0,
        });
    });

    it('treats sostenuto CC 66 as a switch (on only at value >= 64)', () => {
        target_track_id.value = 'track-1';
        const set_sostenuto = vi.fn<(on: boolean, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { ready: true, setSostenuto: set_sostenuto },
                },
            ],
        });

        // Below the switch threshold: off.
        fn(0, 66, 0);
        expect(set_sostenuto).toHaveBeenLastCalledWith(false, LIVE_DISPATCH_FRAME);

        // At/above threshold: on.
        fn(0, 66, 64);
        expect(set_sostenuto).toHaveBeenLastCalledWith(true, LIVE_DISPATCH_FRAME);
    });

    it('treats una corda CC 67 as a switch (on only at value >= 64)', () => {
        target_track_id.value = 'track-1';
        const set_una_corda = vi.fn<(on: boolean, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { ready: true, setUnaCorda: set_una_corda },
                },
            ],
        });

        fn(0, 67, 63);
        expect(set_una_corda).toHaveBeenLastCalledWith(false, LIVE_DISPATCH_FRAME);

        fn(0, 67, 127);
        expect(set_una_corda).toHaveBeenLastCalledWith(true, LIVE_DISPATCH_FRAME);
    });

    it('sends a Grand Boule its pedals natively, with the raw 7-bit value', () => {
        target_track_id.value = 'track-1';
        const set_sustain = vi.fn<(value: number, sampleFrame?: number) => void>();
        const set_sostenuto = vi.fn<(on: boolean, sampleFrame?: number) => void>();
        const set_una_corda = vi.fn<(on: boolean, sampleFrame?: number) => void>();
        const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: grand_boule_track_state,
                eventBus: {
                    emit: (type: string, payload: Record<string, unknown>) => {
                        emitted.push({ type, payload });
                        return Promise.resolve();
                    },
                    on: () => () => {},
                },
            })
        );
        get_track_strip.mockReturnValue(
            grand_boule_strip({
                setSustain: set_sustain,
                setSostenuto: set_sostenuto,
                setUnaCorda: set_una_corda,
            })
        );

        fn(3, 64, 96);
        fn(3, 66, 127);
        fn(3, 67, 0);

        // The raw byte on every one, never the normalized fraction: the
        // engine's body divides CC 64 by full scale itself and reads 66 and 67
        // against its own switch threshold.
        expect(send_native_live_midi_control).toHaveBeenCalledTimes(3);
        expect(send_native_live_midi_control).toHaveBeenNthCalledWith(1, {
            trackId: 'track-1',
            deviceId: 'gb-1',
            controller: 64,
            value: 96,
            channel: 3,
        });
        expect(send_native_live_midi_control).toHaveBeenNthCalledWith(2, {
            trackId: 'track-1',
            deviceId: 'gb-1',
            controller: 66,
            value: 127,
            channel: 3,
        });
        expect(send_native_live_midi_control).toHaveBeenNthCalledWith(3, {
            trackId: 'track-1',
            deviceId: 'gb-1',
            controller: 67,
            value: 0,
            channel: 3,
        });

        // And the Web Audio node takes the same movement, normalized. Both
        // bodies exist; only one of them is audible, and which one that is can
        // change between a press and its release.
        expect(set_sustain).toHaveBeenCalledWith(96 / 127, LIVE_DISPATCH_FRAME);
        expect(set_sostenuto).toHaveBeenCalledWith(true, LIVE_DISPATCH_FRAME);
        expect(set_una_corda).toHaveBeenCalledWith(false, LIVE_DISPATCH_FRAME);

        // The panel reads its pedal indicators off this event whichever
        // carrier sounds the instrument, and the foot moved once per message.
        expect(emitted).toEqual([
            { type: 'midi.pedalCc', payload: { deviceId: 'gb-1', cc: 64, value: 96 / 127 } },
            { type: 'midi.pedalCc', payload: { deviceId: 'gb-1', cc: 66, value: true } },
            { type: 'midi.pedalCc', payload: { deviceId: 'gb-1', cc: 67, value: false } },
        ]);
    });

    it.each([
        { cc: 64, value: 127, setter: 'setSustain' as const, expected: 1 as number | boolean },
        { cc: 66, value: 127, setter: 'setSostenuto' as const, expected: true as number | boolean },
        { cc: 67, value: 0, setter: 'setUnaCorda' as const, expected: false as number | boolean },
    ])('places Grand Boule pedal CC $cc at the frame its event time resolves to', (pedal) => {
        // The harness clock stands at 2 s; the pedal was performed at 2.5 s, so
        // its frame is the arrival frame plus the scheduling budget — not the
        // frame a controller with no timestamp would get.
        const EVENT_TIME_SECONDS = 2.5;
        const EVENT_TIME_FRAME = 120_128;
        target_track_id.value = 'track-1';
        const setters = {
            setSustain: vi.fn<(value: number, sampleFrame?: number) => void>(),
            setSostenuto: vi.fn<(on: boolean, sampleFrame?: number) => void>(),
            setUnaCorda: vi.fn<(on: boolean, sampleFrame?: number) => void>(),
        };
        const fn = handleWebMidiCC._factory(make_dependencies({ getTrackStoreState: grand_boule_track_state }));
        get_track_strip.mockReturnValue(grand_boule_strip(setters));

        fn(0, pedal.cc, pedal.value, { audioTime: EVENT_TIME_SECONDS });

        expect(setters[pedal.setter]).toHaveBeenCalledExactlyOnceWith(pedal.expected, EVENT_TIME_FRAME);
        // The native route takes the raw byte with no frame, as it always did.
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'gb-1', controller: pedal.cc, value: pedal.value, channel: 0 }],
        ]);
    });

    it('places a Levain controller at the frame its event time resolves to', () => {
        target_track_id.value = 'track-1';
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [{ type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } }],
        });

        fn(0, 64, 127, { audioTime: 2.5 });

        expect(handle_cc).toHaveBeenCalledExactlyOnceWith(64, 127, 120_128);
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'lev-1', controller: 64, value: 127, channel: 0 }],
        ]);
    });

    it('never frames a Levain pedal release ahead of the press that a main-thread stall delayed', () => {
        // The press waited 1.2 s, past the credible wait, so its arrival falls
        // back to now; the release waited 0.3 s and so arrived credibly earlier
        // than now. Frame order is apply order in the worklet: a release framed
        // ahead of its press would be applied first and leave the pedal down.
        const performance_now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
        target_track_id.value = 'track-1';
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [{ type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } }],
        });

        try {
            fn(0, 64, 127, 8_800);
            fn(0, 64, 0, 9_700);
        } finally {
            performance_now.mockRestore();
        }

        const frames = handle_cc.mock.calls.map(([, , sampleFrame]) => sampleFrame);
        expect(handle_cc.mock.calls.map(([, value]) => value)).toEqual([127, 0]);
        expect(frames[0]).toBe(LIVE_DISPATCH_FRAME);
        expect(frames[1]).toBeGreaterThanOrEqual(frames[0] ?? Number.POSITIVE_INFINITY);
    });

    it('sends a Grand Boule nothing for a controller that is not a pedal', () => {
        target_track_id.value = 'track-1';
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: grand_boule_track_state,
            })
        );
        get_track_strip.mockReturnValue({ deviceNodes: [] });

        fn(0, 74, 40);

        expect(send_native_live_midi_control).not.toHaveBeenCalled();
    });

    it.each([
        { cc: 64, pressed: 1 as number | boolean, released: 0 as number | boolean },
        { cc: 66, pressed: true as number | boolean, released: false as number | boolean },
        { cc: 67, pressed: true as number | boolean, released: false as number | boolean },
    ])('keeps both Grand Boule bodies in step across a whole pedal movement (CC $cc)', (pedal) => {
        // A session can start, stop, or go shadowed between a press and its
        // release. A pedal is held state with no second message coming to clear
        // it, so neither half may be dropped here on the strength of who holds
        // the device right now: the route takes both and decides for itself
        // which one it can deliver and which one it must remember.
        target_track_id.value = 'track-1';
        // One log for all three setters, so the expectation below also proves
        // no pedal other than the one under test was written.
        const web_audio: Array<number | boolean> = [];
        const set_sustain = vi.fn<(value: number, sampleFrame?: number) => void>((value) => web_audio.push(value));
        const set_sostenuto = vi.fn<(on: boolean, sampleFrame?: number) => void>((on) => web_audio.push(on));
        const set_una_corda = vi.fn<(on: boolean, sampleFrame?: number) => void>((on) => web_audio.push(on));
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: grand_boule_track_state,
            })
        );
        get_track_strip.mockReturnValue(
            grand_boule_strip({
                setSustain: set_sustain,
                setSostenuto: set_sostenuto,
                setUnaCorda: set_una_corda,
            })
        );

        fn(0, pedal.cc, 127);
        fn(0, pedal.cc, 0);

        expect(web_audio).toEqual([pedal.pressed, pedal.released]);
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'gb-1', controller: pedal.cc, value: 127, channel: 0 }],
            [{ trackId: 'track-1', deviceId: 'gb-1', controller: pedal.cc, value: 0, channel: 0 }],
        ]);
    });

    it('does not engage Grand Boule pedals when the device node is not ready', () => {
        target_track_id.value = 'track-1';
        const set_sustain = vi.fn();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'gb-1', type: 'grand-boule' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: { ready: false, setSustain: set_sustain },
                },
            ],
        });

        fn(0, 64, 127);

        expect(set_sustain).not.toHaveBeenCalled();
    });

    it('forwards CC to a Levain device via handleCc', () => {
        target_track_id.value = 'track-1';
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [{ type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } }],
        });

        fn(0, 74, 40);

        expect(handle_cc).toHaveBeenCalledWith(74, 40, LIVE_DISPATCH_FRAME);
    });

    it('sends a Levain CC gesture to the native session as well as the worklet', () => {
        target_track_id.value = 'track-1';
        const handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [{ id: 'track-1', devices: [{ id: 'lev-1', type: 'levain' }] }],
                    selectedTrackId: 'track-1',
                }),
            })
        );
        get_track_strip.mockReturnValue({
            deviceNodes: [{ type: 'levain', deviceId: 'lev-1', levainControls: { ready: true, handleCc: handle_cc } }],
        });

        // Expression, performed on channel 3: the native body reads the same
        // raw 7-bit byte and the same channel the worklet is handed.
        fn(3, 11, 40);

        expect(handle_cc).toHaveBeenCalledWith(11, 40, LIVE_DISPATCH_FRAME);
        expect(send_native_live_midi_control).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'lev-1',
            controller: 11,
            value: 40,
            channel: 3,
        });
    });

    it('ignores MPE slide CC on the global channel (0) even when MPE is enabled', () => {
        // MPE slide (CC 74) is only meaningful on member channels (>= 1). On channel 0
        // (the global/manager channel) it must fall through to ordinary CC handling.
        mpe_enabled.value = true;
        target_track_id.value = 'track-1';
        const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number) => void>();
        const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

        fn(0, 74, 40);

        expect(apply_midi_mappings).toHaveBeenCalledWith(0, 74, 40, 40 / 127);
    });

    describe('high-resolution 14-bit CC (audit MD-7)', () => {
        it('resolves the assembled 14-bit pair to normalized position for MIDI mappings without driving track gain', () => {
            target_track_id.value = 'track-1';
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            // Channel Volume MSB, then its LSB on controller 39.
            fn(0, 7, 100);
            fn(0, 39, 43);

            expect(apply_midi_mappings).toHaveBeenLastCalledWith(0, 7, 100, ((100 << 7) | 43) / 16383);
            expect(set_track_gain).not.toHaveBeenCalled();
        });

        it('separates two LSB refinements a 7-bit path would collapse to one normalized position', () => {
            target_track_id.value = 'track-1';
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            fn(0, 7, 100);
            fn(0, 39, 0);
            const coarse = apply_midi_mappings.mock.calls.at(-1)?.[3];
            fn(0, 39, 127);
            const fine = apply_midi_mappings.mock.calls.at(-1)?.[3];

            expect(coarse).not.toBe(fine);
            expect(fine).toBeGreaterThan(coarse as number);
            expect(set_track_gain).not.toHaveBeenCalled();
        });

        it('addresses a mapping by the MSB controller number when the LSB arrives', () => {
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            fn(0, 7, 64);
            fn(0, 39, 64);

            expect(apply_midi_mappings).toHaveBeenLastCalledWith(0, 7, 64, ((64 << 7) | 64) / 16383);
        });

        it('still lets a 7-bit-only CC 7 reach normalized 1', () => {
            target_track_id.value = 'track-1';
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            fn(0, 7, 127);

            expect(apply_midi_mappings).toHaveBeenLastCalledWith(0, 7, 127, 1);
            expect(set_track_gain).not.toHaveBeenCalled();
        });
    });

    describe('registered parameters (audit MD-8)', () => {
        it('records a held MPE bend when RPN 0 changes its default range', () => {
            mpe_enabled.value = true;
            const noteKey = createWebMidiNoteKey(4, 60);
            activeNotes.set(noteKey, {
                channel: 4,
                note: 60,
                trackId: 'track-a',
                instrumentTrackId: 'track-a',
                startTime: 0,
                startBeat: 0,
                pitchBend: 4096,
            });
            channelToNote.set(4, noteKey);
            const fn = handleWebMidiCC._factory(make_dependencies());

            fn(4, 101, 0);
            fn(4, 100, 0);
            fn(4, 6, 12);

            expect(activeNotes.get(noteKey)?.pitchBendRangeSemitones).toBe(12);
            expect(activeNotes.get(noteKey)?.expressionTrails?.pitchBend).toEqual({
                initial: 4096,
                initialBendRangeSemitones: 48,
                points: [{ offsetSeconds: 2, value: 4096, bendRangeSemitones: 12 }],
            });
        });

        it('does not dispatch the RPN select or Data Entry messages as ordinary CCs', () => {
            target_track_id.value = 'track-1';
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            fn(0, 101, 0);
            fn(0, 100, 0);
            fn(0, 6, 12);
            fn(0, 38, 0);

            expect(apply_midi_mappings).not.toHaveBeenCalled();
        });

        it('returns controller 6 to ordinary dispatch once the Null RPN deselects', () => {
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ applyMidiMappings: apply_midi_mappings }));

            fn(0, 101, 0);
            fn(0, 100, 0);
            fn(0, 6, 12);
            fn(0, 101, 127);
            fn(0, 100, 127);
            fn(0, 6, 96);

            expect(apply_midi_mappings).toHaveBeenCalledTimes(1);
            expect(apply_midi_mappings).toHaveBeenCalledWith(0, 6, 96, 96 / 127);
        });
    });

    describe('channel-mode panic messages (audit MD-6)', () => {
        it('panics on an incoming All Sound Off instead of treating it as a controller', () => {
            const panic = vi.fn();
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(
                make_dependencies({ panicLiveNotes: panic, applyMidiMappings: apply_midi_mappings })
            );

            fn(0, 120, 0);

            expect(panic).toHaveBeenCalledTimes(1);
            expect(apply_midi_mappings).not.toHaveBeenCalled();
        });

        it('panics on an incoming All Notes Off', () => {
            const panic = vi.fn();
            const fn = handleWebMidiCC._factory(make_dependencies({ panicLiveNotes: panic }));

            fn(5, 123, 0);

            expect(panic).toHaveBeenCalledTimes(1);
        });

        it('does not echo the panic back out, which a loopback port would repeat forever', () => {
            const panic = vi.fn<(input?: { notifyOutputs?: boolean }) => void>();
            const fn = handleWebMidiCC._factory(make_dependencies({ panicLiveNotes: panic }));

            fn(0, 123, 0);

            expect(panic).toHaveBeenCalledWith({ notifyOutputs: false });
        });

        it('does not panic on an ordinary controller', () => {
            const panic = vi.fn();
            const fn = handleWebMidiCC._factory(make_dependencies({ panicLiveNotes: panic }));

            fn(0, 74, 40);
            fn(0, 7, 100);

            expect(panic).not.toHaveBeenCalled();
        });
    });

    describe('recording into the take', () => {
        const RECORDING_CLIP_ID = 'clip-rec';

        const recording_track_state = (armed = true) => ({
            tracks: [
                {
                    id: 'track-1',
                    armed,
                    devices: [],
                    clips: [{ id: RECORDING_CLIP_ID, type: 'midi', startBeat: 4, endBeat: 12, midiOffsetBeats: 0 }],
                },
            ],
            selectedTrackId: 'track-1',
        });

        const recording_transport =
            (isRecording = true) =>
            () => ({ isRecording, overdubEnabled: false, isLooping: false, tempo: 120 });

        function recording_dependencies(
            overrides: Partial<HandleWebMidiCCDependencies> = {}
        ): HandleWebMidiCCDependencies {
            return make_dependencies({
                getTrackStoreState: () => recording_track_state(),
                getTransportStoreValue: recording_transport(),
                ...overrides,
            });
        }

        /** An event admitted at a timeline beat, as the dispatcher stamps a recording take's events. */
        const at_beat = (recordingBeat: number) => ({ audioTime: 2, recordingBeat });

        const recorded_cc_rows = () =>
            (recordedControllerTakeState.buffers.get(RECORDING_CLIP_ID)?.cc ?? []).map(
                ({ controller, value, beat, channel }) => ({ controller, value, beat, channel })
            );

        beforeEach(() => {
            target_track_id.value = 'track-1';
            audio_clock.currentTime = 2;
            audio_clock.baseLatency = 0;
            audio_clock.outputLatency = 0;
            tempoMapStore.set({ changes: [] });
            recordedControllerTakeState.buffers.clear();
        });

        afterEach(() => {
            tempoMapStore.set({ changes: [] });
            audio_clock.baseLatency = 0;
            audio_clock.outputLatency = 0;
        });

        it('records a pedal press and release at their clip-relative beats', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 64, 127, at_beat(6));
            fn(0, 64, 0, at_beat(7));

            expect(recorded_cc_rows()).toEqual([
                { controller: 64, value: 127, beat: 2, channel: 0 },
                { controller: 64, value: 0, beat: 3, channel: 0 },
            ]);
        });

        it('records nothing while the transport is not recording', () => {
            const fn = handleWebMidiCC._factory(
                recording_dependencies({ getTransportStoreValue: recording_transport(false) })
            );

            fn(0, 64, 127, at_beat(6));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it('records nothing while the target track is not armed', () => {
            const fn = handleWebMidiCC._factory(
                recording_dependencies({ getTrackStoreState: () => recording_track_state(false) })
            );

            fn(0, 64, 127, at_beat(6));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it('records nothing without a target track', () => {
            target_track_id.value = null;
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 64, 127, at_beat(6));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it('records an ordinary controller on the channel it arrived on', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(3, 1, 90, at_beat(5));

            expect(recorded_cc_rows()).toEqual([{ controller: 1, value: 90, beat: 1, channel: 3 }]);
        });

        it('records unlearned CC 7 and CC 10 into the take', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 7, 100, at_beat(5));
            fn(0, 10, 64, at_beat(6));

            expect(recorded_cc_rows()).toEqual([
                { controller: 7, value: 100, beat: 1, channel: 0 },
                { controller: 10, value: 64, beat: 2, channel: 0 },
            ]);
        });

        it('does not record MIDI-Learn-mapped CC 7 or CC 10, their LSBs included', () => {
            const fn = handleWebMidiCC._factory(
                recording_dependencies({
                    getMidiLearnState: () => ({
                        mappingsSchemaVersion: 1,
                        mappings: [
                            {
                                id: 'mapping-cc7',
                                channel: 0,
                                cc: 7,
                                targetType: 'trackGain',
                                trackId: 'track-1',
                                minValue: 0,
                                maxValue: 1,
                            },
                            {
                                id: 'mapping-cc10',
                                channel: 0,
                                cc: 10,
                                targetType: 'trackPan',
                                trackId: 'track-1',
                                minValue: -50,
                                maxValue: 50,
                            },
                        ],
                        isLearning: false,
                        learningTarget: null,
                    }),
                })
            );

            fn(0, 7, 100, at_beat(5));
            fn(0, 39, 43, at_beat(5.25));
            fn(0, 10, 32, at_beat(6));
            fn(0, 42, 5, at_beat(6.25));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it.each([120, 121, 123, 127])('does not record the channel-mode message %i', (controller) => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, controller, 0, at_beat(6));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it('does not record a controller an active mapping owns', () => {
            const fn = handleWebMidiCC._factory(
                recording_dependencies({
                    getMidiLearnState: () => ({
                        mappingsSchemaVersion: 1,
                        mappings: [
                            {
                                id: 'mapping-1',
                                channel: 3,
                                cc: 1,
                                targetType: 'trackGain',
                                trackId: 'track-1',
                                minValue: 0,
                                maxValue: 1,
                            },
                        ],
                        isLearning: false,
                        learningTarget: null,
                    }),
                })
            );

            fn(3, 1, 90, at_beat(5));
            fn(2, 1, 90, at_beat(5));

            expect(recorded_cc_rows()).toEqual([{ controller: 1, value: 90, beat: 1, channel: 2 }]);
        });

        it('does not record a controller that MIDI learn captures', () => {
            const fn = handleWebMidiCC._factory(
                recording_dependencies({
                    getMidiLearnState: () => ({
                        mappingsSchemaVersion: 1,
                        mappings: [],
                        isLearning: true,
                        learningTarget: { targetType: 'trackGain', trackId: 'track-1' },
                    }),
                })
            );

            fn(3, 1, 90, at_beat(5));

            expect(recordedControllerTakeState.buffers.size).toBe(0);
        });

        it('records an RPN 0 sequence as the four raw messages in arrival order', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 101, 0, at_beat(6));
            fn(0, 100, 0, at_beat(6.25));
            fn(0, 6, 12, at_beat(6.5));
            fn(0, 38, 0, at_beat(6.75));

            expect(recorded_cc_rows()).toEqual([
                { controller: 101, value: 0, beat: 2, channel: 0 },
                { controller: 100, value: 0, beat: 2.25, channel: 0 },
                { controller: 6, value: 12, beat: 2.5, channel: 0 },
                { controller: 38, value: 0, beat: 2.75, channel: 0 },
            ]);
        });

        it('records an RPN 0 sequence ending in the null RPN whole when every message shares one beat', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 101, 0, at_beat(6));
            fn(0, 100, 0, at_beat(6));
            fn(0, 6, 12, at_beat(6));
            fn(0, 38, 0, at_beat(6));
            fn(0, 101, 127, at_beat(6));
            fn(0, 100, 127, at_beat(6));

            expect(recorded_cc_rows()).toEqual([
                { controller: 101, value: 0, beat: 2, channel: 0 },
                { controller: 100, value: 0, beat: 2, channel: 0 },
                { controller: 6, value: 12, beat: 2, channel: 0 },
                { controller: 38, value: 0, beat: 2, channel: 0 },
                { controller: 101, value: 127, beat: 2, channel: 0 },
                { controller: 100, value: 127, beat: 2, channel: 0 },
            ]);
        });

        it('keeps the state from before a Data Entry that is the take first row into the clip', () => {
            channelControllerState.clear();
            for (const [controller, value] of [
                [101, 0],
                [100, 0],
                [6, 12],
                [38, 0],
            ] as const) {
                ingestChannelControlChange({ channel: 0, cc: controller, value });
            }
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 6, 2, at_beat(6));

            const stateAtFirstRow =
                recordedControllerTakeState.buffers.get(RECORDING_CLIP_ID)?.registeredStateAtFirstRow;
            expect(stateAtFirstRow?.map(({ controller, value }) => [controller, value])).toEqual([
                [101, 0],
                [100, 0],
                [6, 12],
                [38, 0],
            ]);
        });

        it('records an unconsumed 14-bit MSB and LSB pair as the two raw messages, not the assembled controller', () => {
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 1, 64, at_beat(6));
            fn(0, 33, 10, at_beat(6.5));

            expect(recorded_cc_rows()).toEqual([
                { controller: 1, value: 64, beat: 2, channel: 0 },
                { controller: 33, value: 10, beat: 2.5, channel: 0 },
            ]);
        });

        it('records both pedal messages of the first latency window at clip beat 0', () => {
            audio_clock.outputLatency = 0.25;
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(0, 64, 0, at_beat(4.1));
            fn(0, 64, 127, at_beat(4.3));

            expect(recorded_cc_rows()).toEqual([
                { controller: 64, value: 0, beat: 0, channel: 0 },
                { controller: 64, value: 127, beat: 0, channel: 0 },
            ]);
        });

        it('keeps MPE member-channel slide as per-note expression and records the master channel controller', () => {
            mpe_enabled.value = true;
            const fn = handleWebMidiCC._factory(recording_dependencies());

            fn(2, 74, 60, at_beat(6));
            fn(0, 74, 60, at_beat(6));

            expect(recorded_cc_rows()).toEqual([{ controller: 74, value: 60, beat: 2, channel: 0 }]);
        });

        it('keeps voicing the live controller when the recording write fails', () => {
            const apply_midi_mappings = vi.fn<(channel: number, cc: number, value: number, position: number) => void>();
            const fn = handleWebMidiCC._factory(
                recording_dependencies({
                    applyMidiMappings: apply_midi_mappings,
                    bufferRecordedMidiCC: () => {
                        throw new Error('buffer unavailable');
                    },
                })
            );

            fn(0, 64, 127, at_beat(6));

            expect(apply_midi_mappings).toHaveBeenCalledWith(0, 64, 127, 1);
        });

        // The note route shares the placement helper with the controller route,
        // so agreement with it alone cannot catch a wrong conversion in both. The
        // clip beat is therefore also derived by hand from the map: beats 0-4 run
        // at 120 BPM (2 s) and beats 4-6 at 60 BPM (2 s), so the event at beat 6
        // sits at 4 s; the 0.375 s of latency (0.25 output + 0.125 track) rewinds
        // it to 3.625 s, which is 1.625 s past beat 4 at one beat per second, beat
        // 5.625 on the timeline and 1.625 in a clip starting at beat 4.
        it('files a controller at the beat a note-on at the same instant gets, across latency and a tempo change', async () => {
            tempoMapStore.set({
                changes: [
                    { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'tempo-1', beat: 4, tempo: 60, curve: 'instant' },
                ],
            });
            audio_clock.outputLatency = 0.25;
            const dependencies = recording_dependencies({ getMixLatencySeconds: () => 0.125 });
            const create_midi_note = vi.fn((pitch: number, startBeat: number, duration: number, velocity: number) => ({
                id: 'note-1',
                pitch,
                startBeat,
                duration,
                velocity,
            }));
            const note_off = handleWebMidiNoteOff._factory({
                ...dependencies,
                createMidiNote: create_midi_note,
                appendRecordedMidiNote: () => {},
                bufferRecordedMidiNote: () => {},
                getSynthParamsForTrack: () => ({ release: 0.3 }),
                processRealtimeMidiInput: async () => [],
                stepRecordNoteOff: () => {},
                sendNativeLiveMidiNote: async () => true,
                takesCarriedNativeNotes: () => false,
            });
            activeNotes.set(createWebMidiNoteKey(0, 60), {
                channel: 0,
                note: 60,
                trackId: 'track-1',
                instrumentTrackId: 'track-1',
                startTime: 1,
                startBeat: 6,
            });
            await note_off(0, 60, 0, at_beat(6));
            const noteStartBeat = create_midi_note.mock.calls[0]?.[1];

            handleWebMidiCC._factory(dependencies)(0, 64, 127, at_beat(6));

            expect(recorded_cc_rows()).toEqual([{ controller: 64, value: 127, beat: noteStartBeat, channel: 0 }]);
            expect(noteStartBeat).toBeCloseTo(1.625, 9);
            expect(recorded_cc_rows()[0]?.beat).toBeCloseTo(1.625, 9);
        });
    });
});

describe('handleWebMidiCC passing a controller through to a hosted instrument (#7685)', () => {
    const send_native_live_midi_channel = vi.fn<typeof sendNativeLiveMidiChannel>(async () => true);
    const hosted_track_state = () => ({
        tracks: [{ id: 'track-1', devices: [{ id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' }] }],
        selectedTrackId: 'track-1',
    });

    function hosted_handler(overrides: Partial<HandleWebMidiCCDependencies> = {}) {
        return handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: hosted_track_state,
                isDeviceCarriedByNativeSession: () => true,
                takesCarriedNativeNotes: () => false,
                sendNativeLiveMidiChannel: send_native_live_midi_channel,
                ...overrides,
            })
        );
    }

    beforeEach(() => {
        resetLiveInputDispatchFrameFloor();
        resetChannelControllerState();
        mpe_enabled.value = false;
        target_track_id.value = 'track-1';
        send_native_live_midi_channel.mockClear();
        set_track_gain.mockClear();
        set_track_pan.mockClear();
    });

    it('sends the controller as the raw message the keyboard sent, on its channel', () => {
        hosted_handler()(0, 1, 90);

        expect(send_native_live_midi_channel).toHaveBeenCalledTimes(1);
        expect(send_native_live_midi_channel).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'plugin-1',
            channel: 0,
            message: { kind: 'control-change', controller: 1, value: 90 },
        });
    });

    it('sends an unmapped LSB under its own controller number, never the MSB number it resolves to', () => {
        const fn = hosted_handler();

        fn(0, 1, 64);
        fn(0, 33, 20);

        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => sent.message)).toEqual([
            { kind: 'control-change', controller: 1, value: 64 },
            { kind: 'control-change', controller: 33, value: 20 },
        ]);
    });

    describe('with MIDI Learn mappings', () => {
        const mapping = (channel: number, cc: number) => ({
            id: `mapping-${channel}-${cc}`,
            channel,
            cc,
            targetType: 'trackPan' as const,
            trackId: 'track-1',
            minValue: -50,
            maxValue: 50,
        });
        const mappedHandler = (...mappings: ReturnType<typeof mapping>[]) =>
            hosted_handler({
                getMidiLearnState: () => ({
                    mappingsSchemaVersion: 1,
                    mappings,
                    isLearning: false,
                    learningTarget: null,
                }),
            });
        const sentMessages = () =>
            send_native_live_midi_channel.mock.calls.map(([sent]) => [sent.channel, sent.message]);

        it('never moves the instrument with a controller a mapping owns', () => {
            mappedHandler(mapping(0, 74))(0, 74, 40);

            expect(sentMessages()).toEqual([]);
        });

        it('still sends an unmapped controller, a mapped number on a channel the mapping does not name, and an RPN select whose number a mapping names', () => {
            const fn = mappedHandler(mapping(0, 74), mapping(0, 101));

            fn(0, 1, 30);
            fn(1, 74, 50);
            fn(0, 101, 0);

            expect(sentMessages()).toEqual([
                [0, { kind: 'control-change', controller: 1, value: 30 }],
                [1, { kind: 'control-change', controller: 74, value: 50 }],
                [0, { kind: 'control-change', controller: 101, value: 0 }],
            ]);
        });

        // The decoder consumes a Data Entry only while a parameter is selected: after the Null
        // RPN controller 6 is an ordinary controller again, and the mapping naming it owns it.
        it('sends a Data Entry whose number a mapping names while a parameter is selected, and withholds it after the Null RPN', () => {
            const fn = mappedHandler(mapping(3, 6));

            fn(3, 101, 0);
            fn(3, 100, 0);
            fn(3, 6, 12);
            fn(3, 101, 127);
            fn(3, 100, 127);
            fn(3, 6, 20);

            expect(sentMessages()).toEqual([
                [3, { kind: 'control-change', controller: 101, value: 0 }],
                [3, { kind: 'control-change', controller: 100, value: 0 }],
                [3, { kind: 'control-change', controller: 6, value: 12 }],
                [3, { kind: 'control-change', controller: 101, value: 127 }],
                [3, { kind: 'control-change', controller: 100, value: 127 }],
            ]);
        });

        it('withholds the LSB of a controller a mapping owns, which drives the same mapped parameter', () => {
            const fn = mappedHandler(mapping(0, 1));

            fn(0, 1, 64);
            fn(0, 33, 20);

            expect(sentMessages()).toEqual([]);
        });

        it('still sends a channel mode message where a mapping names the number', () => {
            mappedHandler(mapping(0, 121))(0, 121, 0);

            expect(sentMessages()).toEqual([[0, { kind: 'control-change', controller: 121, value: 0 }]]);
        });
    });

    it('passes unlearned CC 7, CC 39, CC 10, and CC 42 through raw to the hosted instrument without touching track gain or pan', () => {
        const fn = hosted_handler();

        fn(0, 7, 100);
        fn(0, 39, 43);
        fn(0, 10, 32);
        fn(0, 42, 5);

        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => sent.message)).toEqual([
            { kind: 'control-change', controller: 7, value: 100 },
            { kind: 'control-change', controller: 39, value: 43 },
            { kind: 'control-change', controller: 10, value: 32 },
            { kind: 'control-change', controller: 42, value: 5 },
        ]);
    });

    it('withholds a MIDI-Learn-mapped CC 7 and its LSB CC 39 from the hosted instrument without touching track gain', () => {
        const fn = hosted_handler({
            getMidiLearnState: () => ({
                mappingsSchemaVersion: 1,
                mappings: [
                    {
                        id: 'mapping-cc7',
                        channel: 0,
                        cc: 7,
                        targetType: 'trackGain',
                        trackId: 'track-1',
                        minValue: 0,
                        maxValue: 1,
                    },
                ],
                isLearning: false,
                learningTarget: null,
            }),
        });

        fn(0, 7, 100);
        fn(0, 39, 43);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
        expect(set_track_gain).not.toHaveBeenCalled();
    });

    it('sends an RPN select and its data entry raw although the decoder consumes them', () => {
        const fn = hosted_handler();

        fn(2, 101, 0);
        fn(2, 100, 0);
        fn(2, 6, 12);

        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => sent.message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
        ]);
    });

    it('sends All Sound Off and All Notes Off on to the instrument although the input panics its own notes on them', () => {
        const fn = hosted_handler();

        fn(4, 120, 0);
        fn(4, 123, 0);

        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => [sent.channel, sent.message])).toEqual([
            [4, { kind: 'control-change', controller: 120, value: 0 }],
            [4, { kind: 'control-change', controller: 123, value: 0 }],
        ]);
    });

    it('sends an MPE member channel slide controller on to the instrument as well as to its note', () => {
        mpe_enabled.value = true;

        hosted_handler()(2, 74, 55);

        expect(send_native_live_midi_channel.mock.calls.map(([sent]) => [sent.channel, sent.message])).toEqual([
            [2, { kind: 'control-change', controller: 74, value: 55 }],
        ]);
    });

    it('sends nothing for a controller MIDI Learn captured', () => {
        const fn = hosted_handler({
            getMidiLearnState: () => ({
                mappingsSchemaVersion: 1,
                mappings: [],
                isLearning: true,
                learningTarget: { targetType: 'trackGain', trackId: 'track-1' },
            }),
        });

        fn(0, 1, 90);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
    });

    describe('releasing a pedal lift that stops going through', () => {
        const release = vi.fn<typeof releaseNativeLiveHolds>(async () => undefined);
        const learning = () => ({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'trackGain' as const, trackId: 'track-1' },
        });
        const owning = (channel: number, cc: number) => () => ({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: `mapping-${channel}-${cc}`,
                    channel,
                    cc,
                    targetType: 'trackPan' as const,
                    trackId: 'track-1',
                    minValue: -50,
                    maxValue: 50,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        beforeEach(() => {
            release.mockClear();
        });

        it('releases the sustain on its channel when MIDI Learn captures the lift', () => {
            hosted_handler({ getMidiLearnState: learning, releaseNativeLiveHolds: release })(2, 64, 0);

            expect(release.mock.calls).toEqual([[{ channel: 2, holds: ['sustain'] }]]);
            expect(send_native_live_midi_channel).not.toHaveBeenCalled();
        });

        it('releases the pedal a mapping owns when its lift is withheld, naming the pedal', () => {
            const fn = hosted_handler({ getMidiLearnState: owning(0, 66), releaseNativeLiveHolds: release });

            fn(0, 66, 0);

            expect(release.mock.calls).toEqual([[{ channel: 0, holds: ['sostenuto'] }]]);
            expect(send_native_live_midi_channel).not.toHaveBeenCalled();
        });

        it('releases the soft pedal a mapping owns on a lift below the latch threshold', () => {
            hosted_handler({ getMidiLearnState: owning(5, 67), releaseNativeLiveHolds: release })(5, 67, 63);

            expect(release.mock.calls).toEqual([[{ channel: 5, holds: ['soft'] }]]);
        });

        it('asks for nothing when the withheld message presses the pedal', () => {
            hosted_handler({ getMidiLearnState: owning(0, 64), releaseNativeLiveHolds: release })(0, 64, 127);
            hosted_handler({ getMidiLearnState: learning, releaseNativeLiveHolds: release })(0, 64, 127);

            expect(release).not.toHaveBeenCalled();
        });

        it('asks for nothing when the withheld controller is no pedal', () => {
            hosted_handler({ getMidiLearnState: owning(0, 74), releaseNativeLiveHolds: release })(0, 74, 0);
            hosted_handler({ getMidiLearnState: learning, releaseNativeLiveHolds: release })(0, 1, 0);

            expect(release).not.toHaveBeenCalled();
        });

        it('asks for nothing for a lift of another channel than the mapping names, which goes through', () => {
            hosted_handler({ getMidiLearnState: owning(0, 64), releaseNativeLiveHolds: release })(1, 64, 0);

            expect(release).not.toHaveBeenCalled();
            expect(send_native_live_midi_channel).toHaveBeenCalledTimes(1);
        });

        it('asks for nothing for a lift that goes through to the instrument, which takes the lift itself', () => {
            hosted_handler({ releaseNativeLiveHolds: release })(0, 64, 0);

            expect(release).not.toHaveBeenCalled();
            expect(send_native_live_midi_channel).toHaveBeenCalledTimes(1);
        });
    });

    it('sends nothing to a built-in instrument sink', () => {
        const fn = hosted_handler({
            getTrackStoreState: () => ({
                tracks: [{ id: 'track-1', devices: [{ id: 'fermenter-1', type: 'fermenter' }] }],
                selectedTrackId: 'track-1',
            }),
            takesCarriedNativeNotes: () => true,
        });

        fn(0, 1, 90);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
    });

    it('sends nothing when the track holds a MIDI transform device, whose notes never reach the hosted instrument', () => {
        hosted_handler({
            getTrackStoreState: () => ({
                tracks: [
                    {
                        id: 'track-1',
                        devices: [
                            { id: 'yeast-1', type: 'yeast' },
                            { id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' },
                        ],
                    },
                ],
                selectedTrackId: 'track-1',
            }),
        })(0, 1, 90);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
    });

    it('sends nothing to a hosted instrument the session does not carry', () => {
        hosted_handler({ isDeviceCarriedByNativeSession: () => false })(0, 1, 90);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
    });
});

describe('handleWebMidiCC routed live input', () => {
    it('sends routed sustain press and lift only to the destination hosted instrument', async () => {
        target_track_id.value = 'source-track';
        const send_hosted = vi.fn<typeof sendNativeLiveMidiChannel>(async () => true);
        const release_holds = vi.fn(async () => undefined);
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'source-track',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            devices: [
                                { id: 'source-plugin', type: 'external-plugin', externalInstanceId: 'source-instance' },
                            ],
                            clips: [],
                        },
                        {
                            id: 'dest-track',
                            kind: 'midi',
                            midiOutputTrackId: null,
                            devices: [
                                { id: 'dest-plugin', type: 'external-plugin', externalInstanceId: 'dest-instance' },
                            ],
                            clips: [],
                        },
                    ],
                    selectedTrackId: 'source-track',
                }),
                isDeviceCarriedByNativeSession: () => true,
                sendNativeLiveMidiChannel: send_hosted,
                releaseNativeLiveHolds: release_holds,
            })
        );

        fn(3, 64, 127);
        fn(3, 64, 0);
        await Promise.all(send_hosted.mock.results.map((result) => result.value));

        expect(send_hosted.mock.calls).toEqual([
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 3,
                    message: { kind: 'control-change', controller: 64, value: 127 },
                },
            ],
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 3,
                    message: { kind: 'control-change', controller: 64, value: 0 },
                    letsGo: { holds: ['sustain'] },
                },
            ],
        ]);
        expect(release_holds).not.toHaveBeenCalled();
    });

    const routed_control_tracks = () => ({
        tracks: [
            {
                id: 'source-track',
                kind: 'midi',
                midiOutputTrackId: 'dest-track',
                devices: [{ id: 'source-instrument', type: 'levain' }],
                clips: [],
            },
            {
                id: 'dest-track',
                kind: 'midi',
                midiOutputTrackId: null,
                devices: [{ id: 'dest-instrument', type: 'levain' }],
                clips: [],
            },
        ],
        selectedTrackId: 'source-track',
    });

    const toaster_child_routed_tracks = () => ({
        tracks: [
            {
                id: 'source-track',
                kind: 'midi',
                midiOutputTrackId: 'child-track',
                devices: [{ id: 'source-instrument', type: 'levain' }],
                clips: [],
            },
            {
                id: 'parent-track',
                kind: 'midi',
                midiOutputTrackId: null,
                devices: [
                    { id: 'parent-levain', type: 'levain' },
                    { id: 'parent-toaster', type: 'toaster' },
                ],
                clips: [],
            },
            {
                id: 'child-track',
                kind: 'midi',
                midiOutputTrackId: null,
                parentId: 'parent-track',
                devices: [],
                clips: [],
            },
        ],
        selectedTrackId: 'source-track',
    });

    beforeEach(() => {
        resetLiveInputDispatchFrameFloor();
        activeNotes.clear();
        channelToNote.clear();
        resetChannelControllerState();
        apply_note_expression.mockClear();
        mpe_enabled.value = false;
        target_track_id.value = null;
        send_native_live_midi_control.mockClear();
        get_track_strip.mockReset();
        set_track_gain.mockReset();
        set_track_pan.mockReset();
    });

    it('routes a pedal to the routed destination instrument track', () => {
        target_track_id.value = 'source-track';
        const set_sustain = vi.fn();
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    deviceId: 'gb-dest',
                    type: 'grand-boule',
                    grandBouleControls: {
                        ready: true,
                        setSustain: set_sustain,
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                },
            ],
        });
        const sendNative = vi.fn(async () => true);
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'source-track',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            devices: [],
                            clips: [],
                        },
                        {
                            id: 'dest-track',
                            kind: 'midi',
                            devices: [{ id: 'gb-dest', type: 'grand-boule' }],
                            clips: [],
                        },
                    ],
                    selectedTrackId: 'source-track',
                }),
                sendNativeLiveMidiControl: sendNative,
            })
        );

        fn(0, 64, 100);

        expect(get_track_strip).toHaveBeenCalledWith('dest-track');
        expect(get_track_strip).not.toHaveBeenCalledWith('source-track');
        expect(set_sustain).toHaveBeenCalledOnce();
        expect(set_sustain.mock.calls[0]?.[0]).toBeCloseTo(100 / 127);
        expect(set_sustain.mock.calls[0]?.[1]).toBe(LIVE_DISPATCH_FRAME);
        expect(sendNative).toHaveBeenCalledExactlyOnceWith({
            trackId: 'dest-track',
            deviceId: 'gb-dest',
            controller: 64,
            value: 100,
            channel: 0,
        });
    });

    it('forwards routed unlearned CC7/CC39 and CC10/CC42 to a destination Levain without changing track gain or pan', () => {
        target_track_id.value = 'source-track';
        const dest_handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'levain',
                    deviceId: 'dest-instrument',
                    levainControls: { ready: true, handleCc: dest_handle_cc },
                },
            ],
        });
        const fn = handleWebMidiCC._factory(make_dependencies({ getTrackStoreState: routed_control_tracks }));

        fn(0, 7, 100);
        fn(0, 39, 43);
        fn(0, 10, 32);
        fn(0, 42, 5);

        expect(get_track_strip).toHaveBeenCalledWith('dest-track');
        expect(get_track_strip).not.toHaveBeenCalledWith('source-track');
        expect(dest_handle_cc.mock.calls).toEqual([
            [7, 100, LIVE_DISPATCH_FRAME],
            [39, 43, LIVE_DISPATCH_FRAME],
            [10, 32, LIVE_DISPATCH_FRAME],
            [42, 5, LIVE_DISPATCH_FRAME],
        ]);
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'dest-track', deviceId: 'dest-instrument', controller: 7, value: 100, channel: 0 }],
            [{ trackId: 'dest-track', deviceId: 'dest-instrument', controller: 39, value: 43, channel: 0 }],
            [{ trackId: 'dest-track', deviceId: 'dest-instrument', controller: 10, value: 32, channel: 0 }],
            [{ trackId: 'dest-track', deviceId: 'dest-instrument', controller: 42, value: 5, channel: 0 }],
        ]);
        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
    });

    it('forwards routed unlearned CC7/CC39 and CC10/CC42 to a destination hosted instrument without changing track gain or pan', async () => {
        target_track_id.value = 'source-track';
        const send_hosted = vi.fn<typeof sendNativeLiveMidiChannel>(async () => true);
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'source-track',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            devices: [
                                { id: 'source-plugin', type: 'external-plugin', externalInstanceId: 'source-instance' },
                            ],
                            clips: [],
                        },
                        {
                            id: 'dest-track',
                            kind: 'midi',
                            midiOutputTrackId: null,
                            devices: [
                                { id: 'dest-plugin', type: 'external-plugin', externalInstanceId: 'dest-instance' },
                            ],
                            clips: [],
                        },
                    ],
                    selectedTrackId: 'source-track',
                }),
                isDeviceCarriedByNativeSession: () => true,
                sendNativeLiveMidiChannel: send_hosted,
            })
        );

        fn(1, 7, 100);
        fn(1, 39, 43);
        fn(1, 10, 32);
        fn(1, 42, 5);
        await Promise.all(send_hosted.mock.results.map((result) => result.value));

        expect(send_hosted.mock.calls).toEqual([
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 1,
                    message: { kind: 'control-change', controller: 7, value: 100 },
                },
            ],
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 1,
                    message: { kind: 'control-change', controller: 39, value: 43 },
                },
            ],
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 1,
                    message: { kind: 'control-change', controller: 10, value: 32 },
                },
            ],
            [
                {
                    trackId: 'dest-track',
                    deviceId: 'dest-plugin',
                    channel: 1,
                    message: { kind: 'control-change', controller: 42, value: 5 },
                },
            ],
        ]);
        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
    });

    it('forwards CC7/CC39 and CC10/CC42 routed to a Toaster child onto its instrument-bearing parent', () => {
        target_track_id.value = 'source-track';
        const parent_handle_cc = vi.fn<(cc: number, value: number, sampleFrame?: number) => void>();
        get_track_strip.mockReturnValue({
            deviceNodes: [
                {
                    type: 'levain',
                    deviceId: 'parent-levain',
                    levainControls: { ready: true, handleCc: parent_handle_cc },
                },
            ],
        });
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: toaster_child_routed_tracks,
            })
        );

        fn(0, 7, 100);
        fn(0, 39, 43);
        fn(0, 10, 32);
        fn(0, 42, 5);

        expect(get_track_strip).toHaveBeenCalledWith('parent-track');
        expect(get_track_strip).not.toHaveBeenCalledWith('child-track');
        expect(get_track_strip).not.toHaveBeenCalledWith('source-track');
        expect(parent_handle_cc.mock.calls).toEqual([
            [7, 100, LIVE_DISPATCH_FRAME],
            [39, 43, LIVE_DISPATCH_FRAME],
            [10, 32, LIVE_DISPATCH_FRAME],
            [42, 5, LIVE_DISPATCH_FRAME],
        ]);
        expect(send_native_live_midi_control.mock.calls).toEqual([
            [{ trackId: 'parent-track', deviceId: 'parent-levain', controller: 7, value: 100, channel: 0 }],
            [{ trackId: 'parent-track', deviceId: 'parent-levain', controller: 39, value: 43, channel: 0 }],
            [{ trackId: 'parent-track', deviceId: 'parent-levain', controller: 10, value: 32, channel: 0 }],
            [{ trackId: 'parent-track', deviceId: 'parent-levain', controller: 42, value: 5, channel: 0 }],
        ]);
        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
    });

    it.each([
        [
            'a missing destination',
            [
                {
                    id: 'source-track',
                    kind: 'midi',
                    midiOutputTrackId: 'missing-track',
                    devices: [{ id: 'source-levain', type: 'levain' }],
                    clips: [],
                },
            ],
        ],
        [
            'a non-MIDI destination',
            [
                {
                    id: 'source-track',
                    kind: 'midi',
                    midiOutputTrackId: 'audio-track',
                    devices: [{ id: 'source-levain', type: 'levain' }],
                    clips: [],
                },
                {
                    id: 'audio-track',
                    kind: 'audio',
                    midiOutputTrackId: null,
                    devices: [{ id: 'dest-instrument', type: 'levain' }],
                    clips: [],
                },
            ],
        ],
        [
            'a disabled destination',
            [
                {
                    id: 'source-track',
                    kind: 'midi',
                    midiOutputTrackId: 'dest-track',
                    devices: [{ id: 'source-levain', type: 'levain' }],
                    clips: [],
                },
                {
                    id: 'dest-track',
                    kind: 'midi',
                    midiOutputTrackId: null,
                    disabled: true,
                    devices: [{ id: 'dest-instrument', type: 'levain' }],
                    clips: [],
                },
            ],
        ],
        [
            'a routing cycle',
            [
                {
                    id: 'source-track',
                    kind: 'midi',
                    midiOutputTrackId: 'hop-track',
                    devices: [{ id: 'source-levain', type: 'levain' }],
                    clips: [],
                },
                {
                    id: 'hop-track',
                    kind: 'midi',
                    midiOutputTrackId: 'source-track',
                    devices: [{ id: 'hop-levain', type: 'levain' }],
                    clips: [],
                },
            ],
        ],
    ])('withholds CC7 and CC10 forwarding on %s without changing track gain or pan', (_case, tracks) => {
        target_track_id.value = 'source-track';
        const send_hosted = vi.fn<typeof sendNativeLiveMidiChannel>(async () => true);
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({ tracks, selectedTrackId: 'source-track' }),
                isDeviceCarriedByNativeSession: () => true,
                sendNativeLiveMidiChannel: send_hosted,
            })
        );

        fn(0, 7, 100);
        fn(0, 39, 43);
        fn(0, 10, 32);
        fn(0, 42, 5);

        expect(get_track_strip).not.toHaveBeenCalled();
        expect(send_native_live_midi_control).not.toHaveBeenCalled();
        expect(send_hosted).not.toHaveBeenCalled();
        expect(set_track_gain).not.toHaveBeenCalled();
        expect(set_track_pan).not.toHaveBeenCalled();
    });

    it('records slide but withholds MPE expression while a routed source is muted', () => {
        mpe_enabled.value = true;
        target_track_id.value = 'source-track';
        const key = createWebMidiNoteKey(2, 60);
        activeNotes.set(key, {
            channel: 2,
            note: 60,
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(2, key);
        const fn = handleWebMidiCC._factory(
            make_dependencies({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'source-track',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            muted: true,
                            devices: [],
                            clips: [],
                        },
                        { id: 'dest-track', kind: 'midi', devices: [], clips: [] },
                    ],
                    selectedTrackId: 'source-track',
                }),
            })
        );

        fn(2, 74, 80);

        expect(apply_note_expression).not.toHaveBeenCalled();
        expect(activeNotes.get(key)?.slide).toBe(80);
    });
});
