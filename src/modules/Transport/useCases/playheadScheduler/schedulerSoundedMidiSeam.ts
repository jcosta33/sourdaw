import { soundedLoopSeamRef } from '../../stores/soundedLoopSeamRef';

import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { type SchedulerPendingSeam, type SchedulerTickContext } from './schedulerSessionContext';

export function recordSoundedMidiSeam(
    state: SchedulerTickContext,
    seam: SchedulerPendingSeam,
    passIndex: number
): void {
    if (getOwnedRecordingClipIds().length === 0) {
        return;
    }
    state.soundedMidiSeams.push({
        seamAudioTime: seam.seamAudioTime,
        startBeat: seam.destinationBeat,
        endBeat: seam.endBeat,
        nextPassStartBeat: seam.destinationBeat,
        passIndex,
    });
    soundedLoopSeamRef.current = {
        generation: state.schedulerGeneration,
        passIndex,
        loopStart: seam.destinationBeat,
        loopEnd: seam.endBeat,
    };
}
