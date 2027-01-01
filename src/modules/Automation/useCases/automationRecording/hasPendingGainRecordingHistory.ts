import { getAutomationStoreState } from '../getAutomationStoreState';

import { captureGainRecordingHistoryBoundary } from './captureGainRecordingHistoryBoundary';

export function hasPendingGainRecordingHistory(laneId: string): boolean {
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    return lane !== undefined && captureGainRecordingHistoryBoundary(lane) !== undefined;
}
