/** Private wire contract shared by the Crust node and processor. */
export type CrustOfflineSegment = {
    readonly startFrame: number;
    readonly endFrame: number;
    readonly startValue: number;
    readonly endValue: number;
    readonly restatesSeed?: true;
};

export function isCrustOfflineParameter(name: string): boolean {
    return name === 'satMix';
}

export const CRUST_OFFLINE_AUTOMATION_READY = 'crust-offline-automation-ready';

export type AdmitCrustOfflineAutomation = {
    readonly type: 'admit-crust-offline-automation';
    readonly schemaVersion: 1;
    readonly workletGeneration: number;
    readonly parameter: 'satMix';
    readonly horizon: number;
    readonly segments: readonly CrustOfflineSegment[];
};

function validFrameSpan(segment: CrustOfflineSegment, previousEnd: number, horizon: number): boolean {
    return (
        Number.isSafeInteger(segment.startFrame) &&
        Number.isSafeInteger(segment.endFrame) &&
        segment.startFrame >= previousEnd &&
        segment.endFrame >= segment.startFrame &&
        segment.endFrame <= horizon
    );
}

function validMix(value: number): boolean {
    return Number.isFinite(value) && value >= 0 && value <= 100;
}

export function isValidCrustOfflineSchedule(segments: readonly CrustOfflineSegment[], horizon: number): boolean {
    if (!Number.isSafeInteger(horizon) || horizon < 0 || segments.length === 0) {
        return false;
    }
    let end = 0;
    for (const segment of segments) {
        if (!validFrameSpan(segment, end, horizon) || !validMix(segment.startValue) || !validMix(segment.endValue)) {
            return false;
        }
        end = segment.endFrame;
    }
    return true;
}
