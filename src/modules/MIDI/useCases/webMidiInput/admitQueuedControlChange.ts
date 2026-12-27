import { isControllerCc, isDataEntryCc, MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { type MidiCC } from '../../models/MidiNote';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { ingestChannelControlChange } from '../../repositories/webMidi/ingestChannelControlChange';
import { isRegisteredParameterController } from '../../services/registeredParameterState';
import { readLiveRegisteredStateRows } from '../recordedControllerTake/readLiveRegisteredStateRows';

import { isCapturedByMidiLearn } from './isCapturedByMidiLearn';
import { isRecordingOnArmedTrack } from './isRecordingOnArmedTrack';
import { midiMessageHandlerDependencies } from './midiMessageHandlerDependencies';
import { recordChannelEvent } from './recordChannelEvent';
import { admitsRecordedControlChange } from './recordedControlChangeAdmission';
import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';
import { type AdmittedControlChange, type CapturedInputEventTime } from './resolveInputEventTime';

/**
 * Admits a control change queued behind pending work on its channel during
 * rolling recording, updating RPN/controller state in arrival order and
 * buffering the recorded row without waiting for the instrument worker.
 */
export function admitQueuedControlChange({
    channel,
    cc,
    value,
    timeStamp,
}: Readonly<{
    channel: number;
    cc: number;
    value: number;
    timeStamp: CapturedInputEventTime;
}>): AdmittedControlChange | undefined {
    if (!isControllerCc(cc)) {
        return undefined;
    }
    const trackId = getTargetTrackId();
    if (trackId === null || !isRecordingOnArmedTrack(midiMessageHandlerDependencies, trackId)) {
        return undefined;
    }
    const learnState = midiMessageHandlerDependencies.getMidiLearnState();
    if (isCapturedByMidiLearn(learnState)) {
        return undefined;
    }
    const mpeEnabled = getMpeEnabled();
    let earlierBendRange: number | undefined;
    if (mpeEnabled && channel >= MPE_FIRST_MEMBER_CHANNEL && isDataEntryCc(cc)) {
        earlierBendRange = resolveBendRangeSemitones({ channel, mpeEnabled });
    }
    let registeredStateBefore: MidiCC[] | undefined;
    if (isRegisteredParameterController(cc)) {
        registeredStateBefore = readLiveRegisteredStateRows();
    }
    const controlChange = ingestChannelControlChange({ channel, cc, value });
    let bendRangeSemitones: number | undefined;
    if (controlChange.consumed && earlierBendRange !== undefined) {
        bendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled });
    }
    if (
        admitsRecordedControlChange({
            learnState,
            mpeEnabled,
            channel,
            cc,
            resolvedCc: controlChange.cc,
            consumed: controlChange.consumed,
        })
    ) {
        recordChannelEvent(midiMessageHandlerDependencies, {
            trackId,
            channel,
            event: { kind: 'controlChange', controller: cc, value, registeredStateBefore },
            timeStamp,
        });
    }
    return { controlChange, earlierBendRange, bendRangeSemitones };
}
