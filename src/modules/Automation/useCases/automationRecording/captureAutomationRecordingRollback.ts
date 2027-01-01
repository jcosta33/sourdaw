import { type AutomationPoint } from '../../models/Automation';

import {
    activeRecording,
    laneBaselines,
    ordinaryGainHistory,
    pendingOrdinaryGainHistory,
    pendingOwners,
    pendingPoints,
    touchActive,
    type RecordingSession,
} from './recordingSessionState';
import { retainedGainWritePasses } from './retainedGainWritePasses';
import {
    finalizedGainHistoryEpochs,
    ordinaryGainRecordingWrites,
    writePassCompBaselines,
} from './writePassCompBaselines';

function cloneSessions(source: ReadonlyMap<string, RecordingSession>): Map<string, RecordingSession> {
    return new Map([...source].map(([key, session]) => [key, { ...session }]));
}

function clonePointMap(source: ReadonlyMap<string, AutomationPoint[]>): Map<string, AutomationPoint[]> {
    return new Map([...source].map(([key, points]) => [key, points.map((point) => ({ ...point }))]));
}

function cloneOwnerMap(source: ReadonlyMap<string, Array<symbol | undefined>>): Map<string, Array<symbol | undefined>> {
    return new Map([...source].map(([key, owners]) => [key, [...owners]]));
}

function restoreMap<Value>(target: Map<string, Value>, snapshot: ReadonlyMap<string, Value>): void {
    target.clear();
    for (const [key, value] of snapshot) {
        target.set(key, value);
    }
}

function restoreUnfinalizedLaneMap<Value>(
    target: Map<string, Value>,
    snapshot: ReadonlyMap<string, Value>,
    epochs: ReadonlyMap<string, number>
): void {
    target.clear();
    for (const [key, value] of snapshot) {
        if (finalizedGainHistoryEpochs.get(key) === epochs.get(key)) {
            target.set(key, value);
        }
    }
}

export function captureAutomationRecordingRollback(): () => void {
    const activeSnapshot = cloneSessions(activeRecording);
    const pendingSnapshot = clonePointMap(pendingPoints);
    const ownerSnapshot = cloneOwnerMap(pendingOwners);
    const baselineSnapshot = clonePointMap(laneBaselines);
    const touchSnapshot = new Set(touchActive);
    const compSnapshot = new Map(writePassCompBaselines);
    const epochs = new Map(finalizedGainHistoryEpochs);
    const retainedSnapshot = new Map(retainedGainWritePasses);
    const ordinarySnapshot = new Set(ordinaryGainRecordingWrites);
    const ordinaryHistorySnapshot = new Map(ordinaryGainHistory);
    const pendingHistorySnapshot = new Map(pendingOrdinaryGainHistory);

    return () => {
        restoreMap(activeRecording, cloneSessions(activeSnapshot));
        restoreMap(pendingPoints, clonePointMap(pendingSnapshot));
        restoreMap(pendingOwners, cloneOwnerMap(ownerSnapshot));
        restoreUnfinalizedLaneMap(laneBaselines, clonePointMap(baselineSnapshot), epochs);
        restoreUnfinalizedLaneMap(writePassCompBaselines, compSnapshot, epochs);
        restoreMap(retainedGainWritePasses, retainedSnapshot);
        restoreMap(ordinaryGainHistory, ordinaryHistorySnapshot);
        restoreUnfinalizedLaneMap(pendingOrdinaryGainHistory, pendingHistorySnapshot, epochs);
        ordinaryGainRecordingWrites.clear();
        for (const identity of ordinarySnapshot) {
            ordinaryGainRecordingWrites.add(identity);
        }
        touchActive.clear();
        for (const key of touchSnapshot) {
            touchActive.add(key);
        }
    };
}
