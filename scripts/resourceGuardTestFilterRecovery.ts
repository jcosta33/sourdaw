import type { GuardFailureReceipt } from './guardFailureReceipt.ts';

const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export type ReceiptLaneIdentity = Pick<GuardFailureReceipt, 'lane' | 'branch'>;

export type DetectedLaneIdentity = {
    laneName: string;
    branch: string;
};

export type LaneIdentity = {
    primaryRoot: string;
    laneName: string;
    branch: string;
    worktreePath: string;
    headSha: string;
};

type RecordedTestFilterReplacement =
    { kind: 'separate'; valueIndex: number } | { kind: 'inline'; argumentIndex: number };

type RecordedTestFilter = {
    value: string;
    replacement: RecordedTestFilterReplacement;
};

type ParsedRecordedTestRun = {
    targets: string[];
    filter: RecordedTestFilter;
};

export type ResolvedTestFilterRecovery = {
    command: 'pnpm';
    args: string[];
    targets: string[];
    recordedFilter: string;
    correctedFilter: string;
};

export type TestFilterSelectionProof = {
    command: 'pnpm';
    args: string[];
};

export type ListedExecutableTest = {
    name: string;
    file: string;
};

function validateCorrectedTestFilter(correctedFilter: string): void {
    if (correctedFilter.length === 0) {
        throw new Error('--replace-test-filter corrected test-name filter must not be empty');
    }
    if (correctedFilter.startsWith('-')) {
        throw new Error("--replace-test-filter corrected test-name filter must not start with '-'");
    }
    if (CONTROL_CHARACTERS.test(correctedFilter)) {
        throw new Error('--replace-test-filter corrected test-name filter must not contain control characters');
    }
}

export function parseTestFilterReplacement(value: string | undefined): string {
    if (value === undefined) {
        throw new Error('--replace-test-filter requires a corrected test-name filter');
    }
    validateCorrectedTestFilter(value);
    return value;
}

function requireRecordedFilterValue(value: string | undefined): string {
    if (value === undefined) {
        throw new Error("recorded 'pnpm test:run' receipt has a missing test-name filter value");
    }
    if (value.length === 0) {
        throw new Error("recorded 'pnpm test:run' receipt test-name filter must not be empty");
    }
    if (value.startsWith('-')) {
        throw new Error("recorded 'pnpm test:run' receipt test-name filter must not start with '-'");
    }
    if (CONTROL_CHARACTERS.test(value)) {
        throw new Error("recorded 'pnpm test:run' receipt test-name filter must not contain control characters");
    }
    return value;
}

function validateRecordedTarget(target: string): void {
    if (target.length === 0) {
        throw new Error("recorded 'pnpm test:run' receipt has an empty positional test target");
    }
    if (CONTROL_CHARACTERS.test(target)) {
        throw new Error("recorded 'pnpm test:run' receipt positional test target must not contain control characters");
    }
}

function setRecordedFilter(current: RecordedTestFilter | undefined, filter: RecordedTestFilter): RecordedTestFilter {
    if (current !== undefined) {
        throw new Error(
            "recorded 'pnpm test:run' receipt has multiple test-name filters; --replace-test-filter requires exactly one"
        );
    }
    return filter;
}

function parseRecordedTestRun(args: readonly string[]): ParsedRecordedTestRun {
    const targets: string[] = [];
    let recordedFilter: RecordedTestFilter | undefined;

    for (let index = 1; index < args.length; index += 1) {
        const argument = args[index];

        if (argument === undefined) {
            throw new Error("recorded 'pnpm test:run' receipt has a missing argument");
        }
        if (argument === '--') {
            throw new Error(
                "recorded 'pnpm test:run' receipt contains '--'; --replace-test-filter does not support a recorded argument separator"
            );
        }
        if (argument === '-t' || argument === '--testNamePattern') {
            recordedFilter = setRecordedFilter(recordedFilter, {
                value: requireRecordedFilterValue(args[index + 1]),
                replacement: { kind: 'separate', valueIndex: index + 1 },
            });
            index += 1;
            continue;
        }
        if (argument.startsWith('--testNamePattern=')) {
            recordedFilter = setRecordedFilter(recordedFilter, {
                value: requireRecordedFilterValue(argument.slice('--testNamePattern='.length)),
                replacement: { kind: 'inline', argumentIndex: index },
            });
            continue;
        }
        if (argument.startsWith('-t=')) {
            throw new Error(
                "recorded 'pnpm test:run' receipt uses unsupported test-name filter form '-t=<value>'; use -t <value>, --testNamePattern <value>, or --testNamePattern=<value>"
            );
        }
        if (argument.startsWith('-')) {
            throw new Error(
                `recorded 'pnpm test:run' receipt contains an unsupported argument '${argument}'; --replace-test-filter accepts only positional test targets and one -t, --testNamePattern, or --testNamePattern= filter`
            );
        }
        validateRecordedTarget(argument);
        targets.push(argument);
    }

    if (targets.length === 0) {
        throw new Error(
            "recorded 'pnpm test:run' receipt has no positional test target; --replace-test-filter requires at least one"
        );
    }
    if (recordedFilter === undefined) {
        throw new Error(
            "recorded 'pnpm test:run' receipt has no test-name filter; --replace-test-filter requires exactly one -t, --testNamePattern, or --testNamePattern= filter"
        );
    }
    return { targets, filter: recordedFilter };
}

export function assertReceiptLaneIdentity(receipt: ReceiptLaneIdentity, lane: DetectedLaneIdentity): void {
    if (receipt.lane !== lane.laneName) {
        throw new Error(
            `guard-failure receipt records lane '${receipt.lane}' but the detected lane is '${lane.laneName}'; refusing --replace-test-filter recovery`
        );
    }
    if (receipt.branch !== lane.branch) {
        throw new Error(
            `guard-failure receipt records branch '${receipt.branch}' but the detected branch is '${lane.branch}'; refusing --replace-test-filter recovery`
        );
    }
}

export function resolveTestFilterRecovery(
    receipt: Pick<GuardFailureReceipt, 'command' | 'args'>,
    correctedFilter: string
): ResolvedTestFilterRecovery {
    if (receipt.command !== 'pnpm' || receipt.args[0] !== 'test:run') {
        throw new Error("--replace-test-filter requires a recorded 'pnpm test:run' guard-failure receipt");
    }
    validateCorrectedTestFilter(correctedFilter);

    const parsed = parseRecordedTestRun(receipt.args);
    if (correctedFilter === parsed.filter.value) {
        throw new Error('--replace-test-filter corrected test-name filter must differ from the recorded filter');
    }

    const args = [...receipt.args];
    const replacement = parsed.filter.replacement;
    if (replacement.kind === 'inline') {
        args[replacement.argumentIndex] = `--testNamePattern=${correctedFilter}`;
    } else {
        args[replacement.valueIndex] = correctedFilter;
    }

    return {
        command: 'pnpm',
        args,
        targets: parsed.targets,
        recordedFilter: parsed.filter.value,
        correctedFilter,
    };
}

export function buildTestFilterSelectionProofCommand(input: {
    targets: readonly string[];
    recordedFilter: string;
    jsonPath: string;
}): TestFilterSelectionProof {
    return {
        command: 'pnpm',
        args: [
            'exec',
            'vitest',
            'list',
            ...input.targets,
            '-t',
            input.recordedFilter,
            '--no-staticParse',
            `--json=${input.jsonPath}`,
        ],
    };
}

export function parseVitestListJson(raw: string): ListedExecutableTest[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error('vitest list JSON is malformed');
    }
    if (!Array.isArray(parsed)) {
        throw new TypeError('vitest list JSON must be an array');
    }
    return parsed.map((entry) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new TypeError('vitest list JSON entries must be objects');
        }
        const record = entry as Record<string, unknown>;
        if (typeof record.name !== 'string' || typeof record.file !== 'string') {
            throw new TypeError('vitest list JSON entries must have string name and file fields');
        }
        return { name: record.name, file: record.file };
    });
}

export function sameLaneIdentity(expected: LaneIdentity, actual: LaneIdentity | undefined): boolean {
    return (
        actual !== undefined &&
        expected.primaryRoot === actual.primaryRoot &&
        expected.laneName === actual.laneName &&
        expected.branch === actual.branch &&
        expected.worktreePath === actual.worktreePath &&
        expected.headSha === actual.headSha
    );
}
