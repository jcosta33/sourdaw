import { type AutomationPoint } from '../../models/Automation';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { type publishGainWritePass } from './publishGainWritePass';
import { type writePassCompBaselines } from './writePassCompBaselines';

type RetainedGainWritePass = {
    laneId: string;
    trackId: string;
    points: AutomationPoint[];
    startBeat: number;
    endBeat: number;
    passId: string;
    pin: ReturnType<typeof publishGainWritePass>['pin'];
    segment: ReturnType<typeof writePassCompBaselines.get>;
};

export const retainedGainWritePasses = new Map<string, RetainedGainWritePass>();

export function isGainWriteCaptureHeld(trackId: string): boolean {
    if (retainedGainWritePasses.size === 0) {
        return false;
    }
    const identity = captureGainWriteIdentity(trackId);
    return identity !== undefined && retainedGainWritePasses.has(gainWriteIdentityKey(identity));
}
