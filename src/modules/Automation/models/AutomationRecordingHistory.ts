import { type AutomationPoint, type AutomationWritePassComp } from './Automation';

export type GainRecordingLaneIdentity = {
    rootIdentity: string;
    laneId: string;
    laneObjectId: string | null;
};

export type OrdinaryGainRecordingSegment = {
    pin: GainRecordingLaneIdentity;
    laneId: string;
    trackId: string;
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    comp: AutomationWritePassComp | null;
};

export type GainWritePassBaselineSegment = {
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    beforeComp: AutomationWritePassComp | null;
    afterComp: AutomationWritePassComp | null;
};
