import { type GlobalTimeReplayPlan } from '../models/GlobalTimeReplayPlan';

export type DeleteTimePayload = {
    startBeat: number;
    endBeat: number;
    trackIds?: readonly string[];
    replayPlan?: GlobalTimeReplayPlan;
};

export type DuplicateTimeRangePayload = {
    startBeat: number;
    endBeat: number;
    replayPlan?: GlobalTimeReplayPlan;
};
