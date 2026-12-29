import type { BuiltinDeviceNode } from '../models/AudioEngineState';
import type { DeviceParameterWriteReceipt as WriteReceipt } from '../models/EngineDeviceCollaborators';
import type { RuntimeGrinderPresetInput } from '../models/RuntimeGrinderPreset';
import type {
    DeviceContentLoadOutcome,
    DeviceReadinessFailureStage,
    DeviceReadinessToken as ReadinessToken,
} from './deviceReadinessDiagnostics';
import type { PendingDeviceLoad } from './trackPendingDevicePromotion';

export type InvalidatePendingDeviceLoadInput = {
    deviceId: string;
    expectedPendingLoad?: PendingDeviceLoad;
    failureStage?: DeviceReadinessFailureStage;
    abortPublished?: boolean;
    clearFailure?: boolean;
};

export type PendingLoadReference = Readonly<{ deviceId: string; pendingLoad: PendingDeviceLoad }>;

type PendingDeviceReference = Readonly<{ deviceId: string; device: BuiltinDeviceNode }>;

export type CompletePendingDeviceLoadInput = PendingLoadReference & Readonly<{ finalDn: BuiltinDeviceNode }>;

export type FailInput = Readonly<{
    deviceId: string;
    failedDn: BuiltinDeviceNode;
    replacementDn: BuiltinDeviceNode;
}>;

export type ScheduleFailedDeviceRecoveryInput = Readonly<{ deviceId: string; replacementDn: BuiltinDeviceNode }>;

export type SettleContentLoadInput = Readonly<{
    deviceId: string;
    deviceType: string;
    pendingLoad: PendingDeviceLoad;
    token: ReadinessToken;
    outcome: DeviceContentLoadOutcome;
}>;

export type ContentProgressInput = PendingLoadReference &
    Readonly<{ token: ReadinessToken; epoch: number; progress: number | { type: 'activity' } }>;

export type CreatePendingLoadInput = Readonly<{ parameterIds: readonly string[]; readinessToken: ReadinessToken }>;

export type PendingParameterReceiptInput = PendingDeviceReference &
    Readonly<{ paramId: string; receipt: WriteReceipt }>;

export type PendingPatchInput = PendingDeviceReference & Readonly<{ patch: Record<string, unknown> }>;

type PresetPayload = Readonly<{ input: RuntimeGrinderPresetInput; receipts: readonly WriteReceipt[] }>;

export type PendingGrinderPresetInput = PendingDeviceReference & PresetPayload;

export type PendingBypassInput = PendingDeviceReference & Readonly<{ bypassed: boolean }>;

export type BeginDeviceReadinessInput = Readonly<{ deviceId: string; deviceType: string; requiresContent: boolean }>;

export type RegisterPendingDeviceLoadInput = PendingLoadReference & Readonly<{ loadPromise: Promise<unknown> }>;
