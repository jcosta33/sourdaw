import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';

const mpe_enabled = vi.hoisted(() => ({ value: true }));

const apply_note_expression = vi.hoisted(() => vi.fn());

const target_track_id = vi.hoisted(() => ({ value: null as string | null }));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => mpe_enabled.value,
}));

const engine_double = vi.hoisted(() => ({
    context: { currentTime: 2, sampleRate: 48000 },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    builtinSynthVoice: { read: vi.fn() },
    readAudioEngine: () => engine_double,
    applyNoteExpression: apply_note_expression,
    getCompensationDelay: () => 0,
    getFactoryDrumKitByIndex: () => null,
    isDeviceCarriedByNativeSession: () => false,
    sendNativeLiveMidiChannel: async () => true,
    releaseNativeLiveHolds: async () => undefined,
    discardNativeLiveHoldReleases: async () => undefined,
    sendNativeLiveMidiControl: async () => true,
    sendNativeLiveMidiNote: async () => true,
    takesCarriedNativeNotes: () => false,
}));

const { handleWebMidiChannelPressure } = await import('../handleWebMidiChannelPressure');
const { activeNotes, channelToNote } = await import('../../../repositories/webMidi/state');

/**
 * Frame live expression lands on with the harness clock at 2 s / 48 kHz and no
 * event timestamp: the arrival frame plus the one-render-quantum scheduling
 * budget `resolveInputDispatchFrame` applies (audit MD-1).
 */
const LIVE_DISPATCH_FRAME = 96_128;

describe('handleWebMidiChannelPressure', () => {
    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
        apply_note_expression.mockClear();
        mpe_enabled.value = true;
    });

    // audit MD-2 — pressure must reach the instrument voice, not only note state.
    it('routes pressure to the note instrument through the shared expression surface', () => {
        const key = createWebMidiNoteKey(3, 62);
        activeNotes.set(key, {
            channel: 3,
            note: 62,
            trackId: 'source-track',
            instrumentTrackId: 'instrument-track',
            startTime: 0,
            startBeat: 0,
            pitchBend: -2048,
        });
        channelToNote.set(3, key);

        handleWebMidiChannelPressure(3, 96);

        expect(apply_note_expression).toHaveBeenCalledTimes(1);
        expect(apply_note_expression).toHaveBeenCalledWith({
            trackId: 'instrument-track',
            note: 62,
            channel: 3,
            expression: { pitchBend: -2048, pressure: 96, slide: undefined },
            sampleFrame: LIVE_DISPATCH_FRAME,
        });
    });

    it('does not reach the instrument when no note owns the channel', () => {
        handleWebMidiChannelPressure(5, 96);

        expect(apply_note_expression).not.toHaveBeenCalled();
    });

    it('should store pressure on the active MPE note for the matching channel', () => {
        const matchingKey = createWebMidiNoteKey(3, 62);
        const otherKey = createWebMidiNoteKey(4, 62);
        activeNotes.set(matchingKey, {
            channel: 3,
            note: 62,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
        });
        activeNotes.set(otherKey, {
            channel: 4,
            note: 62,
            trackId: 'track-b',
            instrumentTrackId: 'track-b',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(3, matchingKey);
        channelToNote.set(4, otherKey);

        handleWebMidiChannelPressure(3, 87);

        expect(activeNotes.get(matchingKey)?.pressure).toBe(87);
        expect(activeNotes.get(otherKey)?.pressure).toBeUndefined();
    });

    it('should not update pressure when MPE is disabled', () => {
        mpe_enabled.value = false;
        const key = createWebMidiNoteKey(3, 62);
        activeNotes.set(key, {
            channel: 3,
            note: 62,
            trackId: 'track-a',
            instrumentTrackId: 'track-a',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(3, key);

        handleWebMidiChannelPressure(3, 87);

        expect(activeNotes.get(key)?.pressure).toBeUndefined();
    });
});

describe('handleWebMidiChannelPressure routed-source withholding', () => {
    it.each(['muted', 'disabled'] as const)(
        'withholds pressure expression from a %s routed source while keeping the recorded note state',
        (withheldField) => {
            mpe_enabled.value = true;
            target_track_id.value = 'source-track';
            const key = createWebMidiNoteKey(3, 62);
            activeNotes.set(key, {
                channel: 3,
                note: 62,
                trackId: 'source-track',
                instrumentTrackId: 'dest-track',
                startTime: 0,
                startBeat: 0,
            });
            channelToNote.set(3, key);
            const fn = handleWebMidiChannelPressure._factory({
                getTrackStoreState: () => ({
                    tracks: [
                        {
                            id: 'source-track',
                            kind: 'midi',
                            midiOutputTrackId: 'dest-track',
                            devices: [],
                            [withheldField]: true,
                        },
                        { id: 'dest-track', kind: 'midi', midiOutputTrackId: null, devices: [] },
                    ],
                    selectedTrackId: 'source-track',
                }),
                isDeviceCarriedByNativeSession: () => false,
                takesCarriedNativeNotes: () => false,
                sendNativeLiveMidiChannel: async () => true,
                releaseNativeLiveHolds: async () => undefined,
                discardNativeLiveHoldReleases: async () => undefined,
            });

            fn(3, 96);

            expect(apply_note_expression).not.toHaveBeenCalled();
            expect(activeNotes.get(key)?.pressure).toBe(96);
        }
    );
    it('withholds pressure expression when the routed destination is disabled while keeping the recorded note state', () => {
        mpe_enabled.value = true;
        target_track_id.value = 'source-track';
        const key = createWebMidiNoteKey(3, 62);
        activeNotes.set(key, {
            channel: 3,
            note: 62,
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
        });
        channelToNote.set(3, key);
        const fn = handleWebMidiChannelPressure._factory({
            getTrackStoreState: () => ({
                tracks: [
                    {
                        id: 'source-track',
                        kind: 'midi',
                        midiOutputTrackId: 'dest-track',
                        devices: [],
                    },
                    { id: 'dest-track', kind: 'midi', midiOutputTrackId: null, disabled: true, devices: [] },
                ],
                selectedTrackId: 'source-track',
            }),
            isDeviceCarriedByNativeSession: () => false,
            takesCarriedNativeNotes: () => false,
            sendNativeLiveMidiChannel: async () => true,
            releaseNativeLiveHolds: async () => undefined,
            discardNativeLiveHoldReleases: async () => undefined,
        });

        fn(3, 96);

        expect(apply_note_expression).not.toHaveBeenCalled();
        expect(activeNotes.get(key)?.pressure).toBe(96);
    });
});

describe('handleWebMidiChannelPressure passing pressure through to a hosted instrument (#7685)', () => {
    const send_native_live_midi_channel = vi.fn(async () => true);
    type Dependencies = Parameters<typeof handleWebMidiChannelPressure._factory>[0];

    function handler(device: { id: string; type: string; externalInstanceId?: string }, carriesNotes = false) {
        const dependencies: Dependencies = {
            getTrackStoreState: () => ({ tracks: [{ id: 'track-1', devices: [device] }], selectedTrackId: 'track-1' }),
            isDeviceCarriedByNativeSession: () => true,
            takesCarriedNativeNotes: () => carriesNotes,
            sendNativeLiveMidiChannel: send_native_live_midi_channel,
            releaseNativeLiveHolds: async () => undefined,
            discardNativeLiveHoldReleases: async () => undefined,
        };
        return handleWebMidiChannelPressure._factory(dependencies);
    }

    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
        target_track_id.value = 'track-1';
        send_native_live_midi_channel.mockClear();
    });

    it.each([true, false])('sends the raw pressure on its channel, whatever MPE does with it (MPE %s)', (mpe) => {
        mpe_enabled.value = mpe;

        handler({ id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' })(0, 77);

        expect(send_native_live_midi_channel).toHaveBeenCalledTimes(1);
        expect(send_native_live_midi_channel).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'plugin-1',
            channel: 0,
            message: { kind: 'channel-pressure', value: 77 },
        });
    });

    it('sends the pressure on the channel the keyboard sent it on', () => {
        mpe_enabled.value = false;

        handler({ id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' })(9, 41);

        expect(send_native_live_midi_channel.mock.calls).toEqual([
            [
                {
                    trackId: 'track-1',
                    deviceId: 'plugin-1',
                    channel: 9,
                    message: { kind: 'channel-pressure', value: 41 },
                },
            ],
        ]);
    });

    it('sends nothing to a built-in instrument sink', () => {
        handler({ id: 'fermenter-1', type: 'fermenter' }, true)(0, 77);

        expect(send_native_live_midi_channel).not.toHaveBeenCalled();
    });
});
