/**
 * Pass one channel voice message the player sent to a hosted instrument a
 * native live session is carrying (#7685).
 *
 * MIDI thru, on the route `sendNativeLiveMidiNote` states for a live note and
 * for the same reasons: queued on the session's own chain so it lands behind
 * the batch that built the strip carrying it, and whether a session is armed
 * decided on that queue. The message reaches the instrument at the head of the
 * next block the engine renders and merges with the stored messages the
 * transport plays ({@link AudioGraphSendMidiChannelCommand}). The input sends
 * one only to a device the session carries, and a parked session carries none:
 * its stop forgot the record.
 *
 * A release still owed to the engine ({@link releaseNativeLiveHolds}) goes in
 * front of the message in the same batch, which is what keeps a re-press from
 * ever being undone by an earlier release arriving after it. A pedal or wheel
 * held when input stops reaching the device is released by the engine from its
 * own record, never by anything this route remembers.
 *
 * Answers whether the engine accepted the message: `false` with no session
 * backend armed, or when the engine refused the batch, which changes nothing it
 * holds. The input reports a message the engine did not accept.
 */

import {
    type AudioGraphMidiChannelMessage,
    type AudioGraphSendMidiChannelCommand,
} from '../../models/AudioGraphBackend';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { snapshotPendingLiveHoldReleases } from './snapshotPendingLiveHoldReleases';

export type NativeLiveMidiChannel = Readonly<{
    trackId: string;
    deviceId: string;
    /** MIDI channel, as the engine addresses it: `0` through `15`. */
    channel: number;
    message: AudioGraphMidiChannelMessage;
}>;

export function sendNativeLiveMidiChannel(input: NativeLiveMidiChannel): Promise<boolean> {
    return queueOnNativeLiveGraphSession(async (): Promise<boolean> => {
        const backend = nativeLiveGraphSession.backend;
        if (!backend) {
            return false;
        }
        const command: AudioGraphSendMidiChannelCommand = {
            kind: 'send-midi-channel',
            target: { trackId: input.trackId, deviceId: input.deviceId },
            channel: input.channel,
            message: input.message,
        };
        // Owed releases ride ahead of the message in the same batch, so a
        // re-press never lands before a release issued ahead of it.
        const owed = snapshotPendingLiveHoldReleases();
        const result = await backend.apply({ schemaVersion: 1, commands: [...owed.commands, command] });
        if (result.application === 'applied') {
            owed.settle();
        }
        return result.acceptance === 'accepted';
    });
}
