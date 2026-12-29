import { type captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';
import { type RecordingLanePin } from './recordingSessionState';

export type HostedTouchRecordingClaim = {
    trackId: string;
    parameterId: string;
    laneId: string;
    recordingKey: string;
    lanePin: RecordingLanePin;
    authority: ReturnType<typeof captureTouchAutomationRecordingAuthority>;
    isCurrent: () => boolean;
};

type Operation = { phase: 'sample'; value: number; beat: number; loopWraps: number } | { phase: 'release' | 'cancel' };

type Request = HostedTouchRecordingClaim & { dispatchId: string; consumed: boolean } & Operation;

export const pendingHostedTouchRecordings = {
    nextReceipt: 1,
    requests: new Map<number, Request>(),
};
