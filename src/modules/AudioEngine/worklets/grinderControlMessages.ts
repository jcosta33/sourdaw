import { GRINDER_PARAMETER_COUNT, isGrinderRuntimeParameter } from '../models/GrinderRuntimeControl';
import { type RuntimeGrinderPreset } from '../models/RuntimeGrinderPreset';

import {
    isGrinderNeuralPatch,
    isPresetCorrelation,
    isPresetTarget,
    type GrinderNeuralPatch,
} from './grinderPresetControl';

export const INITIALIZE_FALLBACK_CONTROL_COMMAND = 'initialize-fallback-control';
export const COMPLETE_OFFLINE_GRINDER_SETUP_COMMAND = 'complete-offline-grinder-setup';
export const APPLY_GRINDER_NEURAL_PATCH_COMMAND = 'apply-grinder-neural-patch';

export type UnknownRecord = Record<string, unknown>;

export type FallbackControlTarget = {
    readonly trackId: string;
    readonly deviceId: string;
    readonly deviceType: string;
    readonly parameterIds: readonly string[];
    readonly allowUncapturedImmediate: boolean;
};

export type ScheduledFallbackControl = {
    parameterId: string;
    value: number;
    targetFrame: number;
    deadlineFrame: number;
};

export const MAX_PENDING_FALLBACK_CONTROLS = 32;
const MAX_RUNTIME_CONTROL_ID_LENGTH = 128;

export function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasOnlyKeys(value: UnknownRecord, keys: readonly string[]): boolean {
    const actualKeys = Object.keys(value);
    return actualKeys.length === keys.length && actualKeys.every((key) => keys.includes(key));
}

export function isBoundedId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_RUNTIME_CONTROL_ID_LENGTH;
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value > 0;
}

function isGrinderParameterList(value: unknown): value is string[] {
    return (
        Array.isArray(value) &&
        value.length <= GRINDER_PARAMETER_COUNT &&
        value.every((id: unknown) => typeof id === 'string' && isGrinderRuntimeParameter(id)) &&
        new Set(value).size === value.length
    );
}

function isRecordWithOnlyKeys(value: unknown, keys: readonly string[]): value is UnknownRecord {
    return isRecord(value) && hasOnlyKeys(value, keys);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

type WorkletGenerationCorrelation = { workletGeneration: number };
type SequencedCorrelation = { workletGeneration: number; controlSequence: number };

function isWorkletGenerationCorrelation(value: unknown): value is WorkletGenerationCorrelation {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ['workletGeneration']) &&
        isPositiveSafeInteger(value.workletGeneration)
    );
}

function isSequencedCorrelation(value: unknown): value is SequencedCorrelation {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ['workletGeneration', 'controlSequence']) &&
        isPositiveSafeInteger(value.workletGeneration) &&
        isPositiveSafeInteger(value.controlSequence)
    );
}

const INITIALIZATION_KEYS = ['schemaVersion', 'command', 'target', 'correlation'] as const;
const INITIALIZATION_TARGET_KEYS = [
    'trackId',
    'deviceId',
    'deviceType',
    'parameterIds',
    'allowUncapturedImmediate',
] as const;

type FallbackControlTargetDescription = {
    readonly trackId: string;
    readonly deviceId: string;
    readonly deviceType: string;
    readonly parameterIds: string[];
    readonly allowUncapturedImmediate: boolean;
};

function isFallbackControlTargetDescription(value: unknown): value is FallbackControlTargetDescription {
    return (
        isRecordWithOnlyKeys(value, INITIALIZATION_TARGET_KEYS) &&
        isBoundedId(value.trackId) &&
        isBoundedId(value.deviceId) &&
        isBoundedId(value.deviceType) &&
        typeof value.allowUncapturedImmediate === 'boolean' &&
        isGrinderParameterList(value.parameterIds)
    );
}

export type FallbackControlInitialization = {
    readonly target: FallbackControlTarget;
    readonly workletGeneration: number;
};

function freezeFallbackControlTarget(target: FallbackControlTargetDescription): FallbackControlTarget {
    return Object.freeze({
        trackId: target.trackId,
        deviceId: target.deviceId,
        deviceType: target.deviceType,
        parameterIds: Object.freeze([...target.parameterIds]),
        allowUncapturedImmediate: target.allowUncapturedImmediate,
    });
}

export function parseFallbackControlInitialization(message: UnknownRecord): FallbackControlInitialization | undefined {
    if (!isRecordWithOnlyKeys(message, INITIALIZATION_KEYS)) {
        return undefined;
    }
    if (message.schemaVersion !== 1 || message.command !== INITIALIZE_FALLBACK_CONTROL_COMMAND) {
        return undefined;
    }
    if (!isFallbackControlTargetDescription(message.target)) {
        return undefined;
    }
    if (!isWorkletGenerationCorrelation(message.correlation)) {
        return undefined;
    }
    return {
        target: freezeFallbackControlTarget(message.target),
        workletGeneration: message.correlation.workletGeneration,
    };
}

const FALLBACK_CONTROL_KEYS = ['schemaVersion', 'command', 'target', 'value', 'correlation', 'scheduling'] as const;
const FALLBACK_CONTROL_TARGET_KEYS = ['trackId', 'deviceId', 'deviceType', 'parameterId'] as const;

export type FallbackControlTargetReference = {
    readonly trackId: string;
    readonly deviceId: string;
    readonly deviceType: string;
    readonly parameterId: string;
};

function isFallbackControlTargetReference(value: unknown): value is FallbackControlTargetReference {
    return (
        isRecordWithOnlyKeys(value, FALLBACK_CONTROL_TARGET_KEYS) &&
        isBoundedId(value.trackId) &&
        isBoundedId(value.deviceId) &&
        isBoundedId(value.deviceType) &&
        isBoundedId(value.parameterId)
    );
}

export type ScheduledFallbackScheduling = {
    readonly kind: 'scheduled';
    readonly targetFrame: number;
    readonly deadlineFrame: number;
};

export type FallbackControlScheduling = { readonly kind: 'immediate' } | ScheduledFallbackScheduling;

function parseFallbackControlScheduling(value: unknown): FallbackControlScheduling | undefined {
    if (!isRecordWithOnlyKeys(value, ['targetFrame', 'deadlineFrame'])) {
        return undefined;
    }
    const { targetFrame, deadlineFrame } = value;
    if (targetFrame === null && deadlineFrame === null) {
        return { kind: 'immediate' };
    }
    if (!isNonNegativeSafeInteger(targetFrame)) {
        return undefined;
    }
    if (!isNonNegativeSafeInteger(deadlineFrame)) {
        return undefined;
    }
    if (targetFrame > deadlineFrame) {
        return undefined;
    }
    return { kind: 'scheduled', targetFrame, deadlineFrame };
}

export type ParsedFallbackControl = {
    readonly target: FallbackControlTargetReference;
    readonly value: number;
    readonly workletGeneration: number;
    readonly controlSequence: number;
    readonly scheduling: FallbackControlScheduling;
};

export function parseFallbackControlMessage(message: UnknownRecord): ParsedFallbackControl | undefined {
    if (!isRecordWithOnlyKeys(message, FALLBACK_CONTROL_KEYS)) {
        return undefined;
    }
    if (message.schemaVersion !== 1) {
        return undefined;
    }
    if (!isFallbackControlTargetReference(message.target)) {
        return undefined;
    }
    if (!isFiniteNumber(message.value)) {
        return undefined;
    }
    if (!isSequencedCorrelation(message.correlation)) {
        return undefined;
    }
    const scheduling = parseFallbackControlScheduling(message.scheduling);
    if (!scheduling) {
        return undefined;
    }
    return {
        target: message.target,
        value: message.value,
        workletGeneration: message.correlation.workletGeneration,
        controlSequence: message.correlation.controlSequence,
        scheduling,
    };
}

const NEURAL_PATCH_KEYS = ['schemaVersion', 'command', 'target', 'patch', 'correlation', 'scheduling'] as const;
const NEURAL_PATCH_TARGET_KEYS = ['trackId', 'deviceId', 'deviceType'] as const;

export type NeuralPatchTarget = {
    readonly trackId: string;
    readonly deviceId: string;
    readonly deviceType: 'grinder';
};

function isNeuralPatchTarget(value: unknown): value is NeuralPatchTarget {
    return (
        isRecordWithOnlyKeys(value, NEURAL_PATCH_TARGET_KEYS) &&
        isBoundedId(value.trackId) &&
        isBoundedId(value.deviceId) &&
        value.deviceType === 'grinder'
    );
}

function isImmediateScheduling(value: unknown): boolean {
    return (
        isRecordWithOnlyKeys(value, ['targetFrame', 'deadlineFrame']) &&
        value.targetFrame === null &&
        value.deadlineFrame === null
    );
}

export type ParsedNeuralPatch = {
    readonly target: NeuralPatchTarget;
    readonly patch: GrinderNeuralPatch;
    readonly workletGeneration: number;
    readonly controlSequence: number;
};

export function parseNeuralPatchMessage(message: UnknownRecord): ParsedNeuralPatch | undefined {
    if (!isRecordWithOnlyKeys(message, NEURAL_PATCH_KEYS)) {
        return undefined;
    }
    if (message.schemaVersion !== 1) {
        return undefined;
    }
    if (!isNeuralPatchTarget(message.target)) {
        return undefined;
    }
    if (!isGrinderNeuralPatch(message.patch)) {
        return undefined;
    }
    if (!isSequencedCorrelation(message.correlation)) {
        return undefined;
    }
    if (!isImmediateScheduling(message.scheduling)) {
        return undefined;
    }
    return {
        target: message.target,
        patch: message.patch,
        workletGeneration: message.correlation.workletGeneration,
        controlSequence: message.correlation.controlSequence,
    };
}

const OFFLINE_SETUP_KEYS = ['schemaVersion', 'command', 'target', 'correlation'] as const;
const OFFLINE_SETUP_TARGET_KEYS = ['trackId', 'deviceId', 'deviceType'] as const;
const OFFLINE_SETUP_CORRELATION_KEYS = ['workletGeneration', 'controlSequence'] as const;

function isOfflineSetupTarget(value: unknown, bound: FallbackControlTarget): boolean {
    return (
        isRecordWithOnlyKeys(value, OFFLINE_SETUP_TARGET_KEYS) &&
        value.trackId === bound.trackId &&
        value.deviceId === bound.deviceId &&
        value.deviceType === bound.deviceType
    );
}

function isOfflineSetupCorrelation(value: unknown, generation: number | null, lastControlSequence: number): boolean {
    return (
        isRecordWithOnlyKeys(value, OFFLINE_SETUP_CORRELATION_KEYS) &&
        value.workletGeneration === generation &&
        isNonNegativeSafeInteger(value.controlSequence) &&
        value.controlSequence === lastControlSequence
    );
}

export function isCompleteOfflineSetupMessage(
    message: UnknownRecord,
    bound: FallbackControlTarget,
    generation: number | null,
    lastControlSequence: number
): boolean {
    return (
        isRecordWithOnlyKeys(message, OFFLINE_SETUP_KEYS) &&
        message.schemaVersion === 1 &&
        isOfflineSetupTarget(message.target, bound) &&
        isOfflineSetupCorrelation(message.correlation, generation, lastControlSequence)
    );
}

export function isPresetEnvelope(
    message: UnknownRecord
): message is UnknownRecord & Pick<RuntimeGrinderPreset, 'target' | 'correlation'> {
    return message.schemaVersion === 1 && isPresetTarget(message.target) && isPresetCorrelation(message.correlation);
}
