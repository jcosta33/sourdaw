import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { type GainWritePassBaselineSegment } from '../../models/AutomationRecordingHistory';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { noteOrdinaryGainHistory } from './noteOrdinaryGainHistory';

export const writePassCompBaselines = new Map<string, GainWritePassBaselineSegment>();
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
