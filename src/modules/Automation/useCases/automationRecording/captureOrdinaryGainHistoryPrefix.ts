import { matchesOrdinaryGainHistoryEndpoint } from '../../services/ordinaryGainRecordingHistory';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { commitOrdinaryGainHistoryPrefix } from './commitOrdinaryGainHistoryPrefix';
import { pendingOrdinaryGainHistory } from './recordingSessionState';

type HistoryEndpoint = Omit<Parameters<typeof matchesOrdinaryGainHistoryEndpoint>[1], 'pin'>;

export function captureOrdinaryGainHistoryPrefix(laneId: string, endpoint: HistoryEndpoint): (() => void) | undefined {
    const prefix = pendingOrdinaryGainHistory.get(laneId);
    const last = prefix?.at(-1);
    if (
        !prefix ||
        !last ||
        !matchesOrdinaryGainHistoryEndpoint(prefix, { ...endpoint, pin: captureGainWriteIdentity(last.trackId) })
    ) {
        return undefined;
    }
    return () => {
        if (
            pendingOrdinaryGainHistory.get(laneId) !== prefix ||
            !matchesOrdinaryGainHistoryEndpoint(prefix, { ...endpoint, pin: captureGainWriteIdentity(last.trackId) })
        ) {
            return;
        }
        commitOrdinaryGainHistoryPrefix(laneId, prefix);
    };
}
