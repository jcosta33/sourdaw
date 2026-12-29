import { type captureTouchAutomationRecordingAuthority } from './captureTouchAutomationRecordingAuthority';

export type HostedTouchRecordingClaim = {
    trackId: string;
    parameterId: string;
    laneId: string;
    authority: ReturnType<typeof captureTouchAutomationRecordingAuthority>;
    isCurrent: () => boolean;
};

type Request = HostedTouchRecordingClaim &
    { dispatchId: string; consumed: boolean } & (
        | { phase: 'sample'; value: number; beat: number; loopWraps: number }
        | { phase: 'release' | 'cancel' }
    );

export const pendingHostedTouchRecordings = {
    nextReceipt: 1,
    requests: new Map<number, Request>(),
};
