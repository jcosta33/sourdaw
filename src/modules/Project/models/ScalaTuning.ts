export const STANDARD_A4_ROOT_NOTE = 69;
export const STANDARD_A4_ROOT_FREQ = 440;
export const TUNING_FREQUENCY_COUNT = 128;

export type ProjectTuning = {
    name: string;
    frequencies: number[];
};

export function isValidProjectTuning(value: unknown): value is ProjectTuning {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const candidate = value as { name?: unknown; frequencies?: unknown };
    if (typeof candidate.name !== 'string' || !Array.isArray(candidate.frequencies)) {
        return false;
    }
    if (candidate.frequencies.length !== TUNING_FREQUENCY_COUNT) {
        return false;
    }
    for (let index = 0; index < TUNING_FREQUENCY_COUNT; index += 1) {
        if (!Object.hasOwn(candidate.frequencies, index)) {
            return false;
        }
        const frequency: unknown = candidate.frequencies[index];
        if (typeof frequency !== 'number' || !Number.isFinite(frequency) || frequency <= 0) {
            return false;
        }
    }
    return true;
}

export function cloneProjectTuning(tuning: ProjectTuning): ProjectTuning {
    return {
        name: tuning.name,
        frequencies: [...tuning.frequencies],
    };
}

export function areProjectTuningsEqual(left: ProjectTuning, right: ProjectTuning): boolean {
    if (left.name !== right.name || left.frequencies.length !== right.frequencies.length) {
        return false;
    }
    return left.frequencies.every((frequency, index) => Object.is(frequency, right.frequencies[index]));
}

export const PARSE_ERROR_KINDS = [
    'missing-description',
    'missing-count',
    'invalid-count',
    'count-mismatch',
    'allocation-failed',
    'invalid-cents',
    'invalid-ratio',
    'invalid-numerator',
    'invalid-denominator',
    'zero-numerator',
    'zero-denominator',
    'invalid-integer-ratio',
] as const;

export type ParseSclOutput = {
    name: string;
    description: string;
    frequencies: number[];
};

export type ParseSclError = {
    kind: (typeof PARSE_ERROR_KINDS)[number];
    line: number;
    reason: string;
};

export type ParseSclResult = { status: 'parsed'; scale: ParseSclOutput } | { status: 'invalid'; error: ParseSclError };
