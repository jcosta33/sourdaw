export const FORMAT_DIAGNOSTIC_BYTE_LIMIT = 64 * 1024;

export type FormattingSizeRow = Readonly<{
    path: string;
    category: string;
    old?: Readonly<{ oid: string; mode: string }>;
    next?: Readonly<{ oid: string; mode: string }>;
}>;

export function isFormattingTarget(path: string): boolean {
    return /^(?:src\/.+\.tsx?|(?:scripts|electron|tests\/e2e)\/.+\.ts)$/u.test(path);
}

const UNSAFE_CHARACTERS = '*?[]{}!\\:';

export function unsafeFormattingTarget(path: string): boolean {
    return Array.from(path).some((character) => {
        const code = character.codePointAt(0)!;
        return code < 32 || code === 127 || code === 0xfffd || UNSAFE_CHARACTERS.includes(character);
    });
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
    if (
        (before !== undefined && beforeSize === undefined) ||
        (after !== undefined && afterSize === undefined)
    ) {
        return false;
    }
    const limit = FORMAT_DIAGNOSTIC_BYTE_LIMIT;
    if (afterSize === undefined || afterSize <= limit) {
        return false;
    }
    if (beforeSize === undefined) {
        return true;
    }
    return afterSize > beforeSize;
}

export function formattingGrowthWarnings(
    rows: readonly FormattingSizeRow[],
    sizes: ReadonlyMap<string, number | undefined>
): string[] {
    const candidateRows = rows.filter(isFormattingAdvisoryRow);
    const warnings: string[] = [];
    for (const row of candidateRows) {
        const readSizes = (objects: string[]) => new Map(objects.map((object) => [object, sizes.get(object)]));
        if (shouldWarnFormattingGrowth(row.old?.oid, row.next?.oid, readSizes)) {
            warnings.push(row.path);
        }
    }
    return warnings;
}

export function isFormattingAdvisoryRow(row: FormattingSizeRow): boolean {
    const regular = /^100(?:644|755)$/u;
    return (
        row.category === 'test' &&
        isFormattingTarget(row.path) &&
        !unsafeFormattingTarget(row.path) &&
        (row.old === undefined || regular.test(row.old.mode)) &&
        (row.next === undefined || regular.test(row.next.mode))
    );
}
