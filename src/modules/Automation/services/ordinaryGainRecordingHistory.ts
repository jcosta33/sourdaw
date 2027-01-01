import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint } from '../models/Automation';
import {
    type GainRecordingLaneIdentity,
    type OrdinaryGainRecordingSegment,
} from '../models/AutomationRecordingHistory';

export function followsOrdinaryGainRecordingSegment(
    previous: OrdinaryGainRecordingSegment | undefined,
    next: OrdinaryGainRecordingSegment
): boolean {
    return (
        previous !== undefined &&
        valuesEqual(previous.pin, next.pin) &&
        valuesEqual(previous.afterPoints, next.beforePoints) &&
        valuesEqual(previous.comp, next.comp)
    );
}

export function matchesOrdinaryGainHistoryEndpoint(
    prefix: readonly OrdinaryGainRecordingSegment[],
    endpoint: {
        points: readonly AutomationPoint[];
        comp: OrdinaryGainRecordingSegment['comp'];
        pin: GainRecordingLaneIdentity | undefined;
    }
): boolean {
    const last = prefix.at(-1);
    return (
        last !== undefined &&
        valuesEqual(endpoint.pin, last.pin) &&
        valuesEqual(last.afterPoints, endpoint.points) &&
        valuesEqual(last.comp, endpoint.comp)
    );
}
