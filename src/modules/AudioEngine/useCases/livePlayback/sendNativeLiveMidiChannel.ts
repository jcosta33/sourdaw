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
 * its stop forgot the record, so what a parked engine is handed here are the
 * lifts and recentres the input sends when that stop took its sink away.
 *
 * Answers whether the engine accepted the message: `false` with no session
 * backend armed, or when the engine refused the batch, which changes nothing it
 * holds. The input reads the answer: it keeps a pedal or wheel held only for a
 * message the engine accepted, and reports a release it did not.
 */

import {
    type AudioGraphMidiChannelMessage,
    type AudioGraphSendMidiChannelCommand,
} from '../../models/AudioGraphBackend';

import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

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
        const result = await backend.apply({ schemaVersion: 1, commands: [command] });
        return result.acceptance === 'accepted';
    });
}
