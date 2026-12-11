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
 * A message that lets something go (`letsGo`) whose batch the engine does not
 * apply, or whose send throws, never delivered its lift, so the release of what
 * it names is owed inside this send's own turn on the chain: a press queued
 * behind it then carries that release ahead of itself, and never lands before
 * it. A refusal also tries one flush at once; a throw only owes.
 *
 * Answers whether the engine accepted the message: `false` with no session
 * backend armed, or when the engine refused the batch, which changes nothing it
 * holds. The input reports a message the engine did not accept.
 */

import {
    type AudioGraphMidiChannelMessage,
    type AudioGraphSendMidiChannelCommand,
} from '../../models/AudioGraphBackend';

import { flushPendingLiveHoldReleases } from './flushPendingLiveHoldReleases';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { snapshotPendingLiveHoldReleases } from './snapshotPendingLiveHoldReleases';
import { type NativeLiveHoldRelease, unionIntoPendingLiveHoldReleases } from './unionIntoPendingLiveHoldReleases';

export type NativeLiveMidiChannel = Readonly<{
    trackId: string;
    deviceId: string;
    /** MIDI channel, as the engine addresses it: `0` through `15`. */
    channel: number;
    message: AudioGraphMidiChannelMessage;
    /**
     * What the message lets go on its channel: absent when it lets go nothing,
     * `{}` for every hold, `{ holds }` for the holds it names.
     */
    letsGo?: Pick<NativeLiveHoldRelease, 'holds'>;
}>;

function oweTheLift(input: NativeLiveMidiChannel): void {
    if (input.letsGo) {
        unionIntoPendingLiveHoldReleases({ channel: input.channel, holds: input.letsGo.holds });
    }
}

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
        try {
            const result = await backend.apply({ schemaVersion: 1, commands: [...owed.commands, command] });
            if (result.application === 'applied') {
                owed.settle();
                return true;
            }
            oweTheLift(input);
            if (input.letsGo) {
                await flushPendingLiveHoldReleases();
            }
            return result.acceptance === 'accepted';
        } catch (error) {
            oweTheLift(input);
            throw error;
        }
    });
}
