import { isRecord } from './dsp';

/** Field readers for the hand-written scenario validator; each reports into `errors` with a JSON-pointer-like path. */

export type Errors = string[];

const KEBAB_CASE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function fail(errors: Errors, path: string, message: string): void {
    errors.push(`${path}: ${message}`);
}

/** An object whose keys are checked later, once its kind is known. */
export function readRecord(value: unknown, path: string, errors: Errors): Record<string, unknown> | undefined {
    if (!isRecord(value)) {
        fail(errors, path, 'must be an object');
        return undefined;
    }
    return value;
}

export function readObject(
    value: unknown,
    path: string,
    allowedKeys: readonly string[],
    errors: Errors
): Record<string, unknown> | undefined {
    if (!isRecord(value)) {
        fail(errors, path, 'must be an object');
        return undefined;
    }
    for (const key of Object.keys(value)) {
        if (!allowedKeys.includes(key)) {
            fail(errors, `${path}/${key}`, `unknown key; allowed keys: ${allowedKeys.join(', ')}`);
        }
    }
    return value;
}

export function readString(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors
): string | undefined {
    const value = source[key];
    if (value === undefined) {
        fail(errors, `${path}/${key}`, 'is required');
        return undefined;
    }
    if (typeof value !== 'string' || value.length === 0) {
        fail(errors, `${path}/${key}`, 'must be a non-empty string');
        return undefined;
    }
    return value;
}

export function readKebab(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors
): string | undefined {
    const value = readString(source, key, path, errors);
    if (value !== undefined && !KEBAB_CASE.test(value)) {
        fail(errors, `${path}/${key}`, `must be kebab-case (got ${JSON.stringify(value)})`);
        return undefined;
    }
    return value;
}

export function readEnum<Allowed extends string>(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors,
    allowed: readonly Allowed[]
): Allowed | undefined {
    const value = source[key];
    const match = allowed.find((candidate) => candidate === value);
    if (match === undefined) {
        const reason = value === undefined ? 'is required' : `unknown value ${JSON.stringify(value)}`;
        fail(errors, `${path}/${key}`, `${reason}; allowed: ${allowed.join(', ')}`);
    }
    return match;
}

export type NumberRule = 'finite' | 'positive' | 'nonNegative' | 'positiveInteger';

function violates(value: number, rule: NumberRule): string | null {
    if (rule === 'positive' && !(value > 0)) {
        return 'must be greater than 0';
    }
    if (rule === 'nonNegative' && !(value >= 0)) {
        return 'must be 0 or greater';
    }
    if (rule === 'positiveInteger' && !(Number.isInteger(value) && value >= 1)) {
        return 'must be a positive integer';
    }
    return null;
}

export function readNumberValue(value: unknown, path: string, errors: Errors, rule: NumberRule): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(errors, path, 'must be a finite number');
        return undefined;
    }
    const problem = violates(value, rule);
    if (problem !== null) {
        fail(errors, path, problem);
        return undefined;
    }
    return value;
}

export function readNumber(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors,
    rule: NumberRule
): number | undefined {
    if (source[key] === undefined) {
        fail(errors, `${path}/${key}`, 'is required');
        return undefined;
    }
    return readNumberValue(source[key], `${path}/${key}`, errors, rule);
}

export function readOptionalNumber(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors,
    rule: NumberRule
): number | undefined {
    return source[key] === undefined ? undefined : readNumberValue(source[key], `${path}/${key}`, errors, rule);
}

export function readOptionalBoolean(
    source: Record<string, unknown>,
    key: string,
    path: string,
    errors: Errors
): boolean | undefined {
    const value = source[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        fail(errors, `${path}/${key}`, 'must be a boolean');
        return undefined;
    }
    return value;
}
