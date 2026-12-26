import { PITCH_BEND_CENTER } from '#/utils/midiData';

import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';

import { isRecordingOnArmedTrack } from './isRecordingOnArmedTrack';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordChannelEvent } from './recordChannelEvent';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { type AdmittedPitchBend, type CapturedInputEventTime } from './resolveInputEventTime';

/**
 * Admits a pitch bend queued behind pending work on its channel during rolling
 * recording, capturing its bend range and buffering non-member bends without
 * waiting for the instrument worker.
 */
export function admitQueuedPitchBend({
    channel,
    lsb,
    msb,
    timeStamp,
}: Readonly<{
    channel: number;
    lsb: number;
    msb: number;
    timeStamp: CapturedInputEventTime;
}>): AdmittedPitchBend | undefined {
    const trackId = getTargetTrackId();
    if (trackId === null || !isRecordingOnArmedTrack(midiMessageHandlerDependencies, trackId)) {
        return undefined;
    }
    const mpeEnabled = getMpeEnabled();
    const bendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled });
    if (!(mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL)) {
        recordChannelEvent(midiMessageHandlerDependencies, {
            trackId,
            channel,
            event: {
                kind: 'pitchBend',
                value: ((msb << 7) | lsb) - PITCH_BEND_CENTER,
                channelScoped: !mpeEnabled,
            },
            timeStamp,
        });
    }
    return { bendRangeSemitones };
}
