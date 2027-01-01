import { hasExactKeys, isObj } from '#/utils/payloadValidationPrimitives';

function isString(value: unknown): value is string {
    return typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
    return isString(value) && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(isNonEmptyString);
}

function isOptional<Value>(value: unknown, check: (value: unknown) => value is Value): value is Value | undefined {
    return value === undefined || check(value);
}

function isUniqueNonEmptyStringArray(value: unknown): value is string[] {
    if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
        return false;
    }

    return new Set(value).size === value.length;
}

function hasClipId(param: unknown): param is { clipId: string } {
    return isObj(param) && hasExactKeys(param, ['clipId']) && isNonEmptyString(param.clipId);
}

export const payloadValidationSupport = {
    isString,
    isNonEmptyString,
    isNonEmptyStringArray,
    isOptional,
    isUniqueNonEmptyStringArray,
    hasClipId,
};
