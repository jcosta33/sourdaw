import { type captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';

export type HostedTouchRecordingClaim = {
    trackId: string;
    parameterId: string;
    laneId: string;
    authority: ReturnType<typeof captureTouchAutomationRecordingAuthority>;
    isCurrent: () => boolean;
};

type Operation = { phase: 'sample'; value: number; beat: number; loopWraps: number } | { phase: 'release' | 'cancel' };

type Request = HostedTouchRecordingClaim & { dispatchId: string; consumed: boolean } & Operation;

export const pendingHostedTouchRecordings = {
    nextReceipt: 1,
    requests: new Map<number, Request>(),
};
