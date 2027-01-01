import { execFileSync } from 'node:child_process';

export type ChangedRecord = { path: string; status: string };

function compareText(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

/** Key-sorted change records: a stable manifest order independent of Git's output order. */
export function canonicalChangedRecords(records: readonly ChangedRecord[]): ChangedRecord[] {
    return [...records].sort(
        (left, right) => compareText(left.path, right.path) || compareText(left.status, right.status)
    );
}

/** `git diff --summary` lines in one deterministic order, without blank or trailing-whitespace noise. */
export function normalizeDiffSummary(summary: string): string[] {
    const lines = summary.split('\n').map((line) => line.trim());
    const nonEmpty = lines.filter((line) => line !== '');
    return nonEmpty.sort(compareText);
}

/** Working-tree inputs the selection checkout must hold committed; an uncommitted change to them is refused. */
const SELECTION_INPUTS = [
    'src',
    'public',
    'tests',
    'scripts/e2eFileGraph.ts',
    'tsconfig.json',
    'playwright.config.ts',
    'vite.config.ts',
    'package.json',
];

/** Every path of a NUL-terminated `--name-status -z` diff with the status of its record. */
export function parseChangedRecords(diff: string): ChangedRecord[] {
    if (diff === '') {
        throw new Error('Changed-path diff is empty');
    }
    const fields = diff.split('\0');
    if (fields.pop() !== '') {
        throw new Error('Changed-path diff must be NUL terminated');
    }
    const records: ChangedRecord[] = [];
    for (let index = 0; index < fields.length;) {
        const status = fields[index++];
        if (status === undefined || !/^(?:[AMDUT]|[RC]\d+)$/.test(status)) {
            throw new Error(`Unsupported diff status: ${status}`);
        }
        const count = /^[RC]/.test(status) ? 2 : 1;
        for (let offset = 0; offset < count; offset++) {
            const path = fields[index++];
            if (!path || path.startsWith('/') || path.split('/').includes('..')) {
                throw new Error('Invalid changed path');
            }
            records.push({ path, status });
        }
    }
    return records;
}

export function parseChangedPaths(diff: string): string[] {
    return [...new Set(parseChangedRecords(diff).map((record) => record.path))].sort();
}

export function git(root: string, args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

/** Compare the checked-out PR integration with its first parent, excluding concurrent base changes. */
export function readCheckoutDiff(
    root: string,
    eventBase: string,
    candidateHead: string
): {
    checkout: string;
    firstParent: string;
    diff: string;
    diffSummary: string[];
} {
    const checkout = git(root, ['rev-parse', 'HEAD']).trim();
    let firstParent = eventBase;
    let revisions = [`${eventBase}...${candidateHead}`];
    if (checkout !== candidateHead) {
        const parents = git(root, ['rev-list', '--parents', '-n', '1', checkout]).trim().split(' ');
        if (parents.length !== 3 || parents[0] !== checkout || parents[2] !== candidateHead) {
            throw new Error('Integration commit is not a two-parent merge of the candidate head');
        }
        firstParent = parents[1]!;
        if (git(root, ['merge-base', eventBase, firstParent]).trim() !== eventBase) {
            throw new Error('Integration first parent does not descend from the event base');
        }
        revisions = [firstParent, checkout];
    }
    if (checkout !== candidateHead) {
        if (git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') {
            throw new Error('Selection checkout has dirty tracked inputs');
        }
        // Kept as a fail-closed integrity check: an integration checkout with untracked product, test or
        // config inputs is refused for every `readCheckoutDiff` caller, whatever consumes the diff.
        if (git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...SELECTION_INPUTS]) !== '') {
            throw new Error('Selection checkout has uncommitted inventory or graph inputs');
        }
    }
    return {
        checkout,
        firstParent,
        diff: git(root, ['diff', '--name-status', '-z', '--find-renames', ...revisions, '--']),
        // Mode changes still leave `--name-status` at M; type changes report T; both are visible
        // in the summary. The planner accepts regular create-mode lines for added records and
        // delete/rename/copy lines represented by change records; any unrepresented line forces full.
        diffSummary: normalizeDiffSummary(
            git(root, ['diff', '--summary', '--no-ext-diff', '--find-renames', ...revisions, '--'])
        ),
    };
}
