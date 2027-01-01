import { valuesEqual } from '#/utils/structuralEquality';

import { followsOrdinaryGainRecordingSegment } from '../../services/ordinaryGainRecordingHistory';
import { automationStore } from '../../stores/automationStore';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { laneBaselines, ordinaryGainHistory, pendingOrdinaryGainHistory } from './recordingSessionState';

export function queueOrdinaryGainHistory(trackId: string): void {
    const pin = captureGainWriteIdentity(trackId);
    if (!pin) {
        return;
    }
    const key = gainWriteIdentityKey(pin);
    const segment = ordinaryGainHistory.get(key);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === pin.laneId);
    if (
        !segment ||
        !lane ||
        !valuesEqual(segment.afterPoints, lane.points) ||
        !valuesEqual(segment.comp, lane.writePassComp ?? null)
    ) {
        return;
    }
    let prefix = pendingOrdinaryGainHistory.get(lane.id) ?? [];
    if (!followsOrdinaryGainRecordingSegment(prefix.at(-1), segment)) {
        prefix = [];
    }
    pendingOrdinaryGainHistory.set(lane.id, [...prefix, segment]);
    ordinaryGainHistory.delete(key);
    laneBaselines.delete(lane.id);
}
