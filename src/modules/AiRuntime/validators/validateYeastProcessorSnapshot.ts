import { hasOnlyKeys, isNumber, isObj } from '#/utils/payloadValidationPrimitives';

const YEAST_PROCESSOR_TYPES = new Set([
    'arpeggiator',
    'chord',
    'chordMemory',
    'scale',
    'harmonizer',
    'repeater',
    'velocity',
    'humanizer',
    'filter',
    'transposer',
    'groove',
    'ccGenerator',
    'euclidean',
    'markov',
    'mutation',
]);

export function isYeastProcessorType(value: unknown): value is string {
    return typeof value === 'string' && YEAST_PROCESSOR_TYPES.has(value);
}

function isYeastSavedParameters(value: unknown): boolean {
    return isObj(value) && Reflect.ownKeys(value).every((key) => typeof key === 'string' && isNumber(value[key]));
}

export function isYeastSavedProcessor(value: unknown): boolean {
    return (
        isObj(value) &&
        hasOnlyKeys(value, ['id', 'type', 'name', 'bypassed', 'params']) &&
        typeof value.id === 'string' &&
        value.id.trim().length > 0 &&
        isYeastProcessorType(value.type) &&
        typeof value.name === 'string' &&
        typeof value.bypassed === 'boolean' &&
        (value.params === undefined || isYeastSavedParameters(value.params))
    );
}
