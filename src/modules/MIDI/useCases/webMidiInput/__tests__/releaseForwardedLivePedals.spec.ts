/**
 * A pedal the player holds on a hosted instrument is theirs only while input
 * reaches that instrument (#7685). Each way input stops reaching it — a target
 * switch, an input reset, an unplug, a teardown — must send the lift the player
 * can no longer send. Reset All Controllers lifts a channel's pedals on the
 * instrument, so nothing is left to release; All Notes Off leaves them down.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const send_native_live_midi_channel = vi.hoisted(() => vi.fn(async () => true));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        sendNativeLiveMidiChannel: send_native_live_midi_channel,
        sendNativeLiveMidiNote: vi.fn(async () => true),
        sendNativeLiveMidiControl: vi.fn(async () => true),
        audioEngine: { context: { currentTime: 0 }, getTrackStrip: () => null },
    };
});

const { forwardLiveChannelMessageToHostedSink } = await import('../forwardLiveChannelMessageToHostedSink');
const { registerLivePedalRelease } = await import('../registerLivePedalRelease');
const { setMidiInputTrack } = await import('../setMidiInputTrack');
const { destroyWebMidi } = await import('../destroyWebMidi');
const { forwardedLivePedalState } = await import('../../../repositories/webMidi/forwardedLivePedalState');
const { resetInputDeviceControllerState } =
    await import('../../../repositories/webMidi/resetInputDeviceControllerState');
const { detachActiveInput } = await import('../../../repositories/webMidi/lifecycle/detachActiveInput');
const { setActiveInput } = await import('../../../repositories/webMidi/setActiveInput');
const { setTargetTrackId } = await import('../../../repositories/webMidi/setTargetTrackId');

const deps = {
    getTrackStoreState: () => ({
        tracks: [{ id: 'track-1', devices: [{ id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' }] }],
        selectedTrackId: 'track-1',
    }),
    isDeviceCarriedByNativeSession: () => true,
    takesCarriedNativeNotes: () => false,
    sendNativeLiveMidiChannel: send_native_live_midi_channel,
} as unknown as Parameters<typeof forwardLiveChannelMessageToHostedSink>[0];

const pedal = (controller: number, value: number, channel = 0) =>
    forwardLiveChannelMessageToHostedSink(deps, {
        channel,
        message: { kind: 'control-change', controller, value },
    });

const lift = (controller: number, channel = 0) => ({
    trackId: 'track-1',
    deviceId: 'plugin-1',
    channel,
    message: { kind: 'control-change', controller, value: 0 },
});

/** What the trigger itself sent, apart from the presses forwarded before it. */
function sentBy(trigger: () => void) {
    send_native_live_midi_channel.mockClear();
    trigger();
    return send_native_live_midi_channel.mock.calls.map(([sent]) => sent as ReturnType<typeof lift>);
}

describe('releasing the pedals the player holds on a hosted instrument (#7685)', () => {
    beforeEach(() => {
        forwardedLivePedalState.clear();
        send_native_live_midi_channel.mockClear();
        setActiveInput(null);
        setTargetTrackId('track-1');
        registerLivePedalRelease();
    });

    it('lifts the pedal on the old device when the target track switches', () => {
        pedal(64, 127);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
    });

    it('lifts the pedal when the input device is reset', () => {
        pedal(64, 127);

        expect(sentBy(resetInputDeviceControllerState)).toEqual([lift(64)]);
    });

    it('lifts the pedal when the active input is unplugged', () => {
        pedal(64, 127);
        setActiveInput({ removeEventListener: () => {}, onmidimessage: null } as unknown as MIDIInput);

        expect(sentBy(detachActiveInput)).toEqual([lift(64)]);
    });

    it('lifts the pedal when the input is torn down', () => {
        pedal(64, 127);

        expect(sentBy(destroyWebMidi)).toEqual([lift(64)]);
    });

    it('lifts each pedal and channel it holds, once, and not the one the player already lifted', () => {
        pedal(64, 127, 0);
        pedal(66, 127, 0);
        pedal(64, 127, 3);
        pedal(67, 127, 0);
        pedal(67, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 0), lift(66, 0), lift(64, 3)]);

        setTargetTrackId('track-1');

        expect(sentBy(() => setMidiInputTrack('track-3'))).toEqual([]);
    });

    it('sends nothing when the target does not change', () => {
        pedal(64, 127);

        expect(sentBy(() => setMidiInputTrack('track-1'))).toEqual([]);
    });

    it('forgets the channel’s pedals on Reset All Controllers, which lifts them on the instrument', () => {
        pedal(64, 127, 0);
        pedal(64, 127, 1);

        pedal(121, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 1)]);
    });

    it('still releases the channel’s pedals after All Notes Off, which leaves them down on the instrument', () => {
        pedal(64, 127, 0);
        pedal(64, 127, 1);

        pedal(123, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 0), lift(64, 1)]);
    });
});
