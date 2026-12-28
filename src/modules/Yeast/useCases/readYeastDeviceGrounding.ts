import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import {
    decodeArpPatternParams,
    MAX_ARP_PATTERN_LENGTH,
    MAX_NOTE_SELECTOR_INDEX,
    MIN_ARP_PATTERN_LENGTH,
    sanitizeArpStep,
    type ArpStep,
    type NoteSelector,
    type StepType,
} from '../models/ArpPattern';

import { readYeastDeviceRack } from './readYeastDeviceRack';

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
        typeof value.active !== 'boolean' ||
        !isStepType(value.stepType) ||
        !isNoteSelector(value.noteSelector) ||
        typeof value.velocity !== 'number' ||
        typeof value.velocityOverride !== 'boolean' ||
        typeof value.gateMul !== 'number' ||
        typeof value.octaveOffset !== 'number' ||
        typeof value.semitoneOffset !== 'number' ||
        typeof value.probability !== 'number' ||
        typeof value.ratchet !== 'number'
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

/** Private saved preimages for exact-device command grounding. */
export function readYeastDeviceGrounding(deviceId: string) {
    if (!deviceId.trim()) {
        return null;
    }
    const rack = readYeastDeviceRack(deviceId);
    if (!rack) {
        return null;
    }
    return {
        deviceId,
        processors: rack.processors.map((processor) => ({
            snapshot: structuredClone(processor),
            arpSteps: processor.type === 'arpeggiator' ? decodeArpPatternParams(processor.params) : null,
        })),
    };
}
