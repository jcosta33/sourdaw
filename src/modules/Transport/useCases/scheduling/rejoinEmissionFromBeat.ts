import { getCurrentTime } from '#/modules/AudioEngine/useCases';

import { beatAtSecondsFromAnchor } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { type TempoChange } from '../../stores/tempoMapStore';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

/**
 * The beat a rejoining window opens at: the accumulated beat heard at the
 * clock once track compensation is accounted for. Inside the seam fence the
 * dying pass is still the programme being heard, so the window stays at the
 * incoming pass's loopStart instead of rewinding into the pre-loop tail.
 */
export type RejoinEmissionFromBeatInput = {
    rejoinsAtPlayhead: boolean;
    transport: TransportState;
    changes: readonly TempoChange[];
    accumulatedPosition: number;
    fromBeat: number;
    compensation: number;
    beatToAudioTime: (beat: number) => number;
};

export function rejoinEmissionFromBeat(input: RejoinEmissionFromBeatInput): number {
    const { rejoinsAtPlayhead, transport, changes, accumulatedPosition, fromBeat, compensation, beatToAudioTime } =
        input;
    if (!rejoinsAtPlayhead) {
        return fromBeat;
    }
    const now = getCurrentTime();
    const audibleBeat = beatAtSecondsFromAnchor(
        changes,
        accumulatedPosition,
        now - beatToAudioTime(accumulatedPosition),
        transport.tempo
    );
    const seamAudioTime = schedulerSession.lastLoopSeamAudioTime;
    const seamFenceHolds =
        transport.isLooping === true &&
        seamAudioTime !== null &&
        now >= seamAudioTime &&
        now - seamAudioTime < compensation &&
        accumulatedPosition >= transport.loopStart &&
        audibleBeat < transport.loopStart;
    if (seamFenceHolds) {
        return transport.loopStart;
    }
    return audibleBeat;
}
