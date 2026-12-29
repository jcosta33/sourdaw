import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import {
    MAX_ARP_PATTERN_LENGTH,
    MAX_NOTE_SELECTOR_INDEX,
    MIN_ARP_PATTERN_LENGTH,
    sanitizeArpStep,
    type ArpStep,
    type NoteSelector,
    type StepType,
} from '../models/ArpPattern';

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isStepType(value: unknown): value is StepType {
    return value === 'note' || value === 'rest' || value === 'tie' || value === 'chord' || value === 'random';
}

function isNoteSelector(value: unknown): value is NoteSelector {
    if (!isRecord(value)) {
        return false;
    }
    if (value.type === 'index') {
        return (
            hasKeys(value, ['type', 'index']) &&
            typeof value.index === 'number' &&
            Number.isInteger(value.index) &&
            value.index >= 0 &&
            value.index <= MAX_NOTE_SELECTOR_INDEX
        );
    }
    return (
        hasKeys(value, ['type']) &&
        (value.type === 'next' ||
            value.type === 'previous' ||
            value.type === 'random' ||
            value.type === 'lowest' ||
            value.type === 'highest')
    );
}

function hasStepHeader(
    value: Record<string, unknown>
): value is Record<string, unknown> &
    Pick<ArpStep, 'active' | 'stepType' | 'noteSelector' | 'velocity' | 'velocityOverride'> {
    return (
        typeof value.active === 'boolean' &&
        isStepType(value.stepType) &&
        isNoteSelector(value.noteSelector) &&
        typeof value.velocity === 'number' &&
        typeof value.velocityOverride === 'boolean'
    );
}

function hasStepTiming(
    value: Record<string, unknown>
): value is Record<string, unknown> &
    Pick<ArpStep, 'gateMul' | 'octaveOffset' | 'semitoneOffset' | 'probability' | 'ratchet'> {
    return (
        typeof value.gateMul === 'number' &&
        typeof value.octaveOffset === 'number' &&
        typeof value.semitoneOffset === 'number' &&
        typeof value.probability === 'number' &&
        typeof value.ratchet === 'number'
    );
}

function isArpStep(value: unknown): value is ArpStep {
    if (
        !isRecord(value) ||
        !hasKeys(value, [
            'active',
            'stepType',
            'noteSelector',
            'velocity',
            'velocityOverride',
            'gateMul',
            'octaveOffset',
            'semitoneOffset',
            'probability',
            'ratchet',
        ]) ||
        !hasStepHeader(value) ||
        !hasStepTiming(value)
    ) {
        return false;
    }

    const step: ArpStep = {
        active: value.active,
        stepType: value.stepType,
        noteSelector: value.noteSelector,
        velocity: value.velocity,
        velocityOverride: value.velocityOverride,
        gateMul: value.gateMul,
        octaveOffset: value.octaveOffset,
        semitoneOffset: value.semitoneOffset,
        probability: value.probability,
        ratchet: value.ratchet,
    };
    return (
        [step.velocity, step.gateMul, step.octaveOffset, step.semitoneOffset, step.probability, step.ratchet].every(
            Number.isFinite
        ) && valuesEqual(step, sanitizeArpStep(step))
    );
}

/** Strict external pattern admission using the owner's codec ranges. */
export function parseYeastArpPattern(value: unknown): ArpStep[] | null {
    if (
        !Array.isArray(value) ||
        value.length < MIN_ARP_PATTERN_LENGTH ||
        value.length > MAX_ARP_PATTERN_LENGTH ||
        Reflect.ownKeys(value).length !== value.length + 1
    ) {
        return null;
    }
    const steps: ArpStep[] = [];
    for (let index = 0; index < value.length; index += 1) {
        const step: unknown = value[index];
        if (!Object.hasOwn(value, index) || !isArpStep(step)) {
            return null;
        }
        steps.push(step);
    }
    return structuredClone(steps);
}
