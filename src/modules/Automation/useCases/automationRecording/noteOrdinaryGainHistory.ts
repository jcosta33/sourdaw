import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { ordinaryGainHistory } from './recordingSessionState';
import { type writePassCompBaselines } from './writePassCompBaselines';

export function noteOrdinaryGainHistory(
    before: AutomationLane,
    afterPoints: AutomationPoint[],
    compound: ReturnType<typeof writePassCompBaselines.get>
): void {
    if (before.parameterId !== 'gain' || before.clipId !== undefined || compound !== undefined) {
        return;
    }
    const pin = captureGainWriteIdentity(before.trackId);
    if (!pin || pin.laneId !== before.id) {
        return;
    }
    const key = gainWriteIdentityKey(pin);
    const previous = ordinaryGainHistory.get(key);
    const comp = before.writePassComp ?? null;
    let beforePoints = before.points;
    if (previous && valuesEqual(previous.afterPoints, before.points) && valuesEqual(previous.comp, comp)) {
        beforePoints = previous.beforePoints;
    }
    ordinaryGainHistory.set(key, {
        pin,
        laneId: before.id,
        trackId: before.trackId,
        beforePoints: structuredClone(beforePoints),
        afterPoints: structuredClone(afterPoints),
        comp: structuredClone(comp),
    });
}
