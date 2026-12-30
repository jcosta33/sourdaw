import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';

type CapturedSegment = {
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    beforeComp: AutomationWritePassComp | null;
    afterComp: AutomationWritePassComp | null;
};

export const writePassCompBaselines = new Map<string, CapturedSegment>();
export const ordinaryGainRecordingWrites = new Set<string>();

export function recordOrdinaryAutomationWrite(before: AutomationLane, afterPoints: AutomationPoint[]): void {
    if (before.parameterId === 'gain') {
        const identity = captureGainWriteIdentity(before.trackId);
        if (identity?.laneId === before.id) {
            ordinaryGainRecordingWrites.add(gainWriteIdentityKey(identity));
        }
    }
    const segment = writePassCompBaselines.get(before.id);
    if (segment === undefined) {
        return;
    }
    const beforeComp = before.writePassComp ?? null;
    const continues = valuesEqual(segment.afterPoints, before.points) && valuesEqual(segment.afterComp, beforeComp);
    writePassCompBaselines.set(before.id, {
        beforePoints: continues ? segment.beforePoints : structuredClone(before.points),
        beforeComp: continues ? segment.beforeComp : structuredClone(beforeComp),
        afterPoints: structuredClone(afterPoints),
        afterComp: structuredClone(beforeComp),
    });
}
