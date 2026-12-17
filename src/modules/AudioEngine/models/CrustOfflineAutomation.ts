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

export function isValidCrustOfflineSchedule(segments: readonly CrustOfflineSegment[], horizon: number): boolean {
    if (!Number.isSafeInteger(horizon) || horizon < 0 || segments.length === 0) {
        return false;
    }
    let end = 0;
    for (const segment of segments) {
        if (
            !Number.isSafeInteger(segment.startFrame) ||
            !Number.isSafeInteger(segment.endFrame) ||
            segment.startFrame < end ||
            segment.endFrame < segment.startFrame ||
            segment.endFrame > horizon ||
            !Number.isFinite(segment.startValue) ||
            segment.startValue < 0 ||
            segment.startValue > 100 ||
            !Number.isFinite(segment.endValue) ||
            segment.endValue < 0 ||
            segment.endValue > 100
        ) {
            return false;
        }
        end = segment.endFrame;
    }
    return true;
}
