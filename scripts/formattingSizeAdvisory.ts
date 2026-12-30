export const FORMAT_DIAGNOSTIC_BYTE_LIMIT = 64 * 1024;

export function isFormattingTarget(path: string): boolean {
    return /^(?:src\/.+\.tsx?|(?:scripts|electron|tests\/e2e)\/.+\.ts)$/u.test(path);
}

export function shouldWarnFormattingGrowth(before: number | undefined, after: number | undefined): boolean {
    if (after === undefined || after <= FORMAT_DIAGNOSTIC_BYTE_LIMIT) {
        return false;
    }
    if (before === undefined) {
        return true;
    }
    return after > before;
}
