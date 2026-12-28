import { type HeldSynthVoice } from './heldSynthVoiceState';

export function createLateSynthLanes({
    followedParams,
    laneParams,
    eligibleLaneIds,
    trackId,
    gateEndTime,
}: {
    followedParams: ReadonlySet<string>;
    laneParams: ReadonlySet<string>;
    eligibleLaneIds: (trackId: string) => ReadonlySet<string>;
    trackId: string;
    gateEndTime: number;
}): HeldSynthVoice['lateLanes'] {
    if (followedParams.size <= laneParams.size) {
        return undefined;
    }
    return { params: new Set(), eligibleLaneIds: eligibleLaneIds(trackId), gateEndTime };
}
