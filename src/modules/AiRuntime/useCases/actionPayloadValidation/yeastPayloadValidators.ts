import {
    hasExactKeys,
    hasOnlyKeys,
    isInRange,
    isNonNegativeNumber,
    isNumber,
    isObj,
} from '#/utils/payloadValidationPrimitives';

import { isYeastProcessorType, isYeastSavedProcessor } from '../../validators/validateYeastProcessorSnapshot';

import { type OwnedPayloadValidatorPool, type PayloadOf } from './contracts';
import { payloadValidationSupport } from './payloadValidationSupport';

const { isString, isNonEmptyString, isNonEmptyStringArray } = payloadValidationSupport;

const YEAST_STEP_TYPES = new Set(['note', 'rest', 'tie', 'chord', 'random']);
const YEAST_NOTE_SELECTOR_TYPES = new Set(['next', 'previous', 'index', 'random', 'lowest', 'highest']);

function isYeastNoteSelector(value: unknown): boolean {
    return (
        isObj(value) &&
        hasOnlyKeys(value, ['type', 'index']) &&
        isString(value.type) &&
        YEAST_NOTE_SELECTOR_TYPES.has(value.type) &&
        (value.type !== 'index' || (isNonNegativeNumber(value.index) && Number.isInteger(value.index)))
    );
}

function hasValidYeastArpStepKeys(value: Record<string, unknown>): boolean {
    return hasExactKeys(value, [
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
    ]);
}

function hasValidYeastArpStepType(value: Record<string, unknown>): boolean {
    return (
        isString(value.stepType) && YEAST_STEP_TYPES.has(value.stepType) && isYeastNoteSelector(value.noteSelector)
    );
}

function hasValidYeastArpVelocity(value: Record<string, unknown>): boolean {
    return (
        isInRange(value.velocity, 1, 127) &&
        Number.isInteger(value.velocity) &&
        typeof value.velocityOverride === 'boolean'
    );
}

function hasValidYeastArpOffsets(value: Record<string, unknown>): boolean {
    return (
        isInRange(value.gateMul, 0.1, 2) &&
        isInRange(value.octaveOffset, -3, 3) &&
        Number.isInteger(value.octaveOffset) &&
        isInRange(value.semitoneOffset, -12, 12) &&
        Number.isInteger(value.semitoneOffset)
    );
}

function hasValidYeastArpProbability(value: Record<string, unknown>): boolean {
    return (
        isInRange(value.probability, 0, 1) &&
        isInRange(value.ratchet, 1, 4) &&
        Number.isInteger(value.ratchet)
    );
}

function isYeastArpStep(value: unknown): boolean {
    if (!isObj(value)) {
        return false;
    }
    return (
        hasValidYeastArpStepKeys(value) &&
        typeof value.active === 'boolean' &&
        hasValidYeastArpStepType(value) &&
        hasValidYeastArpVelocity(value) &&
        hasValidYeastArpOffsets(value) &&
        hasValidYeastArpProbability(value)
    );
}

function hasValidYeastArpShape(param: Record<string, unknown>): boolean {
    return (
        hasExactKeys(param, ['processorId', 'steps']) ||
        (hasExactKeys(param, ['deviceId', 'processorId', 'steps', 'expectedSteps']) &&
            isNonEmptyString(param.deviceId) &&
            Array.isArray(param.expectedSteps) &&
            param.expectedSteps.length > 0 &&
            param.expectedSteps.length <= 32 &&
            param.expectedSteps.every(isYeastArpStep))
    );
}

function hasValidYeastScalarShape(param: Record<string, unknown>): boolean {
    return (
        hasExactKeys(param, ['processorId', 'paramId', 'value']) ||
        (hasExactKeys(param, ['deviceId', 'processorId', 'paramId', 'value', 'expectedValuePresent']) &&
            isNonEmptyString(param.deviceId) &&
            param.expectedValuePresent === false) ||
        (hasExactKeys(param, [
            'deviceId',
            'processorId',
            'paramId',
            'value',
            'expectedValuePresent',
            'expectedValue',
        ]) &&
            isNonEmptyString(param.deviceId) &&
            param.expectedValuePresent === true &&
            isNumber(param.expectedValue))
    );
}

export const yeastPayloadValidators = {
    // Yeast rack — the `expected*` payload fields are internal replay guards,
    // not provider arguments, so the exact-keys checks reject them
    // (same treatment as selectTake's expectedSelectedTakeId).
    setYeastProcessorParam: (param): param is PayloadOf<'setYeastProcessorParam'> =>
        isObj(param) &&
        hasValidYeastScalarShape(param) &&
        isNonEmptyString(param.processorId) &&
        isNonEmptyString(param.paramId) &&
        isNumber(param.value),
    setYeastArpPattern: (param): param is PayloadOf<'setYeastArpPattern'> =>
        isObj(param) &&
        hasValidYeastArpShape(param) &&
        isNonEmptyString(param.processorId) &&
        Array.isArray(param.steps) &&
        param.steps.length > 0 &&
        param.steps.length <= 32 &&
        param.steps.every(isYeastArpStep),
    setYeastProcessorBypass: (param): param is PayloadOf<'setYeastProcessorBypass'> =>
        isObj(param) &&
        (hasExactKeys(param, ['processorId', 'bypassed']) ||
            (hasExactKeys(param, ['deviceId', 'processorId', 'bypassed', 'expectedBypassed']) &&
                isNonEmptyString(param.deviceId) &&
                typeof param.expectedBypassed === 'boolean')) &&
        isNonEmptyString(param.processorId) &&
        typeof param.bypassed === 'boolean',
    addYeastProcessor: (param): param is PayloadOf<'addYeastProcessor'> =>
        isObj(param) &&
        (hasExactKeys(param, ['processorId', 'type', 'name']) ||
            (hasExactKeys(param, ['deviceId', 'processorId', 'type', 'name']) && isNonEmptyString(param.deviceId))) &&
        isNonEmptyString(param.processorId) &&
        isYeastProcessorType(param.type) &&
        isNonEmptyString(param.name),
    removeYeastProcessor: (param): param is PayloadOf<'removeYeastProcessor'> =>
        isObj(param) &&
        isNonEmptyString(param.processorId) &&
        (hasExactKeys(param, ['processorId']) ||
            (hasExactKeys(param, ['deviceId', 'processorId', 'expectedProcessor', 'expectedIndex']) &&
                isNonEmptyString(param.deviceId) &&
                isYeastSavedProcessor(param.expectedProcessor) &&
                isObj(param.expectedProcessor) &&
                param.expectedProcessor.id === param.processorId &&
                isNonNegativeNumber(param.expectedIndex) &&
                Number.isInteger(param.expectedIndex))),
    reorderYeastProcessor: (param): param is PayloadOf<'reorderYeastProcessor'> =>
        isObj(param) &&
        (hasExactKeys(param, ['processorId', 'toIndex']) ||
            (hasExactKeys(param, ['deviceId', 'processorId', 'toIndex', 'expectedOrder']) &&
                isNonEmptyString(param.deviceId) &&
                isNonEmptyStringArray(param.expectedOrder))) &&
        isNonEmptyString(param.processorId) &&
        isNonNegativeNumber(param.toIndex) &&
        Number.isInteger(param.toIndex),
} as const satisfies OwnedPayloadValidatorPool;
