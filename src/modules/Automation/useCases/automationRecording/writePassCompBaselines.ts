import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { noteOrdinaryGainHistory } from './noteOrdinaryGainHistory';

type CapturedSegment = {
    beforePoints: AutomationPoint[];
    afterPoints: AutomationPoint[];
    beforeComp: AutomationWritePassComp | null;
    afterComp: AutomationWritePassComp | null;
};

export const writePassCompBaselines = new Map<string, CapturedSegment>();
export const ordinaryGainRecordingWrites = new Set<string>();
export const finalizedGainHistoryEpochs = new Map<string, number>();

export function recordOrdinaryAutomationWrite(before: AutomationLane, afterPoints: AutomationPoint[]): void {
    const segment = writePassCompBaselines.get(before.id);
    noteOrdinaryGainHistory(before, afterPoints, segment);
    if (before.parameterId === 'gain') {
        const identity = captureGainWriteIdentity(before.trackId);
        if (identity?.laneId === before.id) {
            ordinaryGainRecordingWrites.add(gainWriteIdentityKey(identity));
        }
    }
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
