import { isCrumbsDevice } from './CrumbsNode';

import type {
    createDeviceReadinessDiagnostics,
    DeviceReadinessFailureStage,
    DeviceReadinessToken,
} from './deviceReadinessDiagnostics';
import type { PendingDeviceLoad } from './trackPendingDevicePromotion';
import type { WasmDeviceDescriptor } from './wasmDeviceRegistry';

export type InvalidatePendingDeviceLoadInput = {
    deviceId: string;
    expectedPendingLoad?: PendingDeviceLoad;
    failureStage?: DeviceReadinessFailureStage;
    abortPublished?: boolean;
    clearFailure?: boolean;
};

type ContentPorts = {
    deviceId: string;
    deviceType: string;
    pending: PendingDeviceLoad;
    readiness: DeviceReadinessToken;
    pendingLoads: Map<string, PendingDeviceLoad>;
    readinessTokens: Map<string, DeviceReadinessToken>;
    failed: Set<string>;
    diagnostics: () => ReturnType<typeof createDeviceReadinessDiagnostics>;
};
export function createTrackDeviceContentCallbacks(
    p: ContentPorts
): Pick<Parameters<WasmDeviceDescriptor['create']>[0], 'onContentLoadSettled' | 'onContentProgress'> {
    return {
        onContentLoadSettled(outcome) {
            if (
                isCrumbsDevice(p.deviceType) &&
                (p.readinessTokens.get(p.deviceId) !== p.readiness || p.pending.abortController.signal.aborted)
            ) {
                return;
            }
            if (outcome === 'failed') {
                p.failed.add(p.deviceId);
            }
            p.diagnostics().markContentSettled({ token: p.readiness, outcome });
        },
        onContentProgress(epoch, progress) {
            if (p.pendingLoads.get(p.deviceId) !== p.pending || p.pending.abortController.signal.aborted) {
                return;
            }
            if (typeof progress !== 'number') {
                p.diagnostics().markContentActivity({ token: p.readiness, epoch });
                return;
            }
            p.diagnostics().markContentProgress({ token: p.readiness, epoch, progress });
        },
    };
}
