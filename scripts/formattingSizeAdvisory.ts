export const FORMAT_DIAGNOSTIC_BYTE_LIMIT = 64 * 1024;

export function isFormattingTarget(path: string): boolean {
    return /^(?:src\/.+\.tsx?|(?:scripts|electron|tests\/e2e)\/.+\.ts)$/u.test(path);
}

export function shouldWarnFormattingGrowth(
    before: string | undefined,
    after: string | undefined,
    readSizes: (objects: string[]) => Map<string, number | undefined>
): boolean {
    const sizes = readSizes([before, after].filter((value): value is string => value !== undefined));
    if (before !== undefined && !sizes.has(before)) {
        return false;
    }
    if (after !== undefined && !sizes.has(after)) {
        return false;
    }
    const beforeSize = before === undefined ? undefined : sizes.get(before);
    const afterSize = after === undefined ? undefined : sizes.get(after);
    const limit = FORMAT_DIAGNOSTIC_BYTE_LIMIT;
    if (afterSize === undefined || afterSize <= limit) {
        return false;
    }
    if (beforeSize === undefined) {
        return true;
    }
    return afterSize > beforeSize;
}
