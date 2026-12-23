import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ModulatorMappingSnapshot, type ModulatorSnapshot } from '../../events/automationAppActions';
import { modulationStore } from '../../stores/modulationStore';

export type ModulatorPatchSnapshot = {
    name?: string;
    enabled?: boolean;
    trackId?: string;
};

type MappingTargetSnapshot = Pick<ModulatorMappingSnapshot, 'targetTrackId' | 'targetDeviceId' | 'targetParamId'>;
type LfoConfig = Extract<ModulatorSnapshot['config'], { kind: 'lfo' }>;
type EnvelopeConfig = Extract<ModulatorSnapshot['config'], { kind: 'envelope' }>;
type StepConfig = Extract<ModulatorSnapshot['config'], { kind: 'step' }>;

export function cloneMappingSnapshot(mapping: ModulatorMappingSnapshot): ModulatorMappingSnapshot {
    return {
        targetTrackId: mapping.targetTrackId,
        targetDeviceId: mapping.targetDeviceId,
        targetParamId: mapping.targetParamId,
        amount: mapping.amount,
    };
}

export function cloneMappingTarget(target: MappingTargetSnapshot): MappingTargetSnapshot {
    return {
        targetTrackId: target.targetTrackId,
        targetDeviceId: target.targetDeviceId,
        targetParamId: target.targetParamId,
    };
}

function cloneConfig(config: ModulatorSnapshot['config']): ModulatorSnapshot['config'] {
    if (config.kind === 'step') {
        return {
            kind: 'step',
            steps: Array.from(config.steps),
            rate: config.rate,
            smooth: config.smooth,
        };
    }
    if (config.kind === 'lfo') {
        return {
            kind: 'lfo',
            waveform: config.waveform,
            rate: config.rate,
            sync: config.sync,
            phase: config.phase,
            depth: config.depth,
        };
    }
    return {
        kind: 'envelope',
        attack: config.attack,
        decay: config.decay,
        sustain: config.sustain,
        release: config.release,
        triggerMode: config.triggerMode,
    };
}

export function cloneModulatorData(modulator: Omit<ModulatorSnapshot, 'id'>): Omit<ModulatorSnapshot, 'id'> {
    return {
        name: modulator.name,
        trackId: modulator.trackId,
        kind: modulator.kind,
        config: cloneConfig(modulator.config),
        mappings: modulator.mappings.map(cloneMappingSnapshot),
        enabled: modulator.enabled,
    };
}

export function cloneModulatorSnapshot(id: string, modulator: Omit<ModulatorSnapshot, 'id'>): ModulatorSnapshot {
    return {
        id,
        ...cloneModulatorData(modulator),
    };
}

export function sameMappingTarget(left: unknown, right: unknown): boolean {
    if (!isRecord(left) || !isRecord(right)) {
        return false;
    }
    return (
        left.targetTrackId === right.targetTrackId &&
        left.targetDeviceId === right.targetDeviceId &&
        left.targetParamId === right.targetParamId
    );
}

export function mappingsMatch(left: unknown, right: unknown): boolean {
    return isRecord(left) && isRecord(right) && sameMappingTarget(left, right) && left.amount === right.amount;
}

function lfoConfigsMatch(left: LfoConfig, right: Record<string, unknown>): boolean {
    return (
        left.waveform === right.waveform &&
        left.rate === right.rate &&
        left.sync === right.sync &&
        left.phase === right.phase &&
        left.depth === right.depth
    );
}

function envelopeConfigsMatch(left: EnvelopeConfig, right: Record<string, unknown>): boolean {
    return (
        left.attack === right.attack &&
        left.decay === right.decay &&
        left.sustain === right.sustain &&
        left.release === right.release &&
        left.triggerMode === right.triggerMode
    );
}

function stepConfigsMatch(left: StepConfig, right: Record<string, unknown>): boolean {
    const rightSteps = right.steps;
    return (
        Array.isArray(left.steps) &&
        Array.isArray(rightSteps) &&
        left.rate === right.rate &&
        left.smooth === right.smooth &&
        left.steps.length === rightSteps.length &&
        left.steps.every((step, index) => step === rightSteps[index])
    );
}

function configsMatch(left: ModulatorSnapshot['config'], right: unknown): boolean {
    if (!isRecord(left) || !isRecord(right)) {
        return false;
    }
    if (left.kind === 'lfo' && right.kind === 'lfo') {
        return lfoConfigsMatch(left, right);
    }
    if (left.kind === 'envelope' && right.kind === 'envelope') {
        return envelopeConfigsMatch(left, right);
    }
    if (left.kind === 'step' && right.kind === 'step') {
        return stepConfigsMatch(left, right);
    }
    return false;
}

export function modulatorsMatch(actual: ModulatorSnapshot, expected: unknown): boolean {
    if (!isRecord(actual) || !isRecord(expected) || !Array.isArray(actual.mappings)) {
        return false;
    }
    const expectedMappings = expected.mappings;
    if (!Array.isArray(expectedMappings)) {
        return false;
    }
    return (
        actual.id === expected.id &&
        actual.name === expected.name &&
        actual.trackId === expected.trackId &&
        actual.enabled === expected.enabled &&
        actual.kind === expected.kind &&
        configsMatch(actual.config, expected.config) &&
        actual.mappings.length === expectedMappings.length &&
        actual.mappings.every((mapping, index) => {
            const expectedMapping: unknown = expectedMappings[index];
            return expectedMapping !== undefined && mappingsMatch(mapping, expectedMapping);
        })
    );
}

export function modulatorMatchesExpectedPatch(modulator: ModulatorSnapshot, expectedPatch: unknown): boolean {
    if (!isRecord(modulator) || !isRecord(expectedPatch)) {
        return false;
    }
    if (expectedPatch.name !== undefined && modulator.name !== expectedPatch.name) {
        return false;
    }
    if (expectedPatch.enabled !== undefined && modulator.enabled !== expectedPatch.enabled) {
        return false;
    }
    if (expectedPatch.trackId !== undefined && modulator.trackId !== expectedPatch.trackId) {
        return false;
    }
    return true;
}

export function patchAlreadyMatchesModulator(modulator: ModulatorSnapshot, patch: ModulatorPatchSnapshot): boolean {
    if (patch.name !== undefined && modulator.name !== patch.name) {
        return false;
    }
    if (patch.enabled !== undefined && modulator.enabled !== patch.enabled) {
        return false;
    }
    if (patch.trackId !== undefined && modulator.trackId !== patch.trackId) {
        return false;
    }
    return true;
}

function applyModulatorPatch(modulator: ModulatorSnapshot, patch: ModulatorPatchSnapshot): ModulatorSnapshot {
    return {
        ...modulator,
        name: patch.name ?? modulator.name,
        enabled: patch.enabled ?? modulator.enabled,
        trackId: patch.trackId ?? modulator.trackId,
    };
}

function applyMappingAddition(projected: ModulatorSnapshot, mapping: ModulatorMappingSnapshot): ModulatorSnapshot {
    if (projected.mappings.some((existing) => sameMappingTarget(existing, mapping))) {
        return projected;
    }
    return {
        ...projected,
        mappings: [...projected.mappings, cloneMappingSnapshot(mapping)],
    };
}

function applyExistingModulatorAction(
    projected: ModulatorSnapshot,
    candidate: AppAction,
    modulatorId: string
): ModulatorSnapshot {
    if (candidate.type === 'updateModulator' && candidate.payload.modulatorId === modulatorId) {
        return applyModulatorPatch(projected, candidate.payload.patch);
    }
    if (candidate.type === 'addMapping' && candidate.payload.modulatorId === modulatorId) {
        return applyMappingAddition(projected, candidate.payload.mapping);
    }
    if (candidate.type === 'removeMapping' && candidate.payload.modulatorId === modulatorId) {
        return {
            ...projected,
            mappings: projected.mappings.filter((mapping) => !sameMappingTarget(mapping, candidate.payload.target)),
        };
    }
    return projected;
}

function applyBatchActionToModulator(
    projected: ModulatorSnapshot | undefined,
    candidate: AppAction,
    modulatorId: string
): ModulatorSnapshot | undefined {
    if (candidate.type === 'addModulator' && candidate.payload.modulatorId === modulatorId && !projected) {
        return cloneModulatorSnapshot(modulatorId, candidate.payload.modulator);
    }
    if (candidate.type === 'removeModulator' && candidate.payload.modulatorId === modulatorId) {
        return undefined;
    }
    if (!projected) {
        return undefined;
    }
    return applyExistingModulatorAction(projected, candidate, modulatorId);
}

export function projectModulatorState(
    modulatorId: string,
    context?: HandlerValidationContext
): ModulatorSnapshot | undefined {
    const live = modulationStore.value?.modulators.find((candidate) => candidate.id === modulatorId);
    let projected: ModulatorSnapshot | undefined;
    if (live) {
        projected = cloneModulatorSnapshot(live.id, live);
    }
    if (!context) {
        return projected;
    }
    for (const candidate of context.actions.slice(0, context.actionIndex)) {
        projected = applyBatchActionToModulator(projected, candidate, modulatorId);
    }
    return projected;
}
