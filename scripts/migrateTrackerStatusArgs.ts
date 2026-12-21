import { fail } from './prContract.ts';

export const MIGRATE_STATUS_USAGE =
    'usage: pnpm issue:migrate-status [--apply] [--resolve-active-claims] [--only <issue>] [--resolve-ready-conflicts] [--legacy-allowlist <path>] [--retire-labels] [--resume-apply ordinary|conflicts] [--limit <n>] [--json]';

export type MigrateStatusArgs = {
    help: boolean;
    apply: boolean;
    retireLabels: boolean;
    json: boolean;
    resolveActiveClaims: boolean;
    resolveReadyConflicts: boolean;
    legacyAllowlist?: string;
    only?: number;
    resumeApply?: 'ordinary' | 'conflicts';
    limit?: number;
};

const MIGRATE_STATUS_BOOLEAN_FLAGS = new Set<string>([
    '--apply',
    '--retire-labels',
    '--json',
    '--resolve-active-claims',
    '--resolve-ready-conflicts',
]);

function parseLegacyAllowlistValue(value: string | undefined): string {
    if (value === undefined || value.startsWith('--')) {
        fail('missing value for --legacy-allowlist');
    }
    const path = value.trim();
    if (path === '') {
        fail('--legacy-allowlist is empty');
    }
    return path;
}

function parseOnlyValue(value: string | undefined): number {
    if (value === undefined || value.startsWith('--')) {
        fail('missing value for --only');
    }
    const text = value.trim();
    if (!/^[1-9][0-9]*$/.test(text)) {
        fail('--only requires a positive issue number');
    }
    const number = Number(text);
    if (!Number.isSafeInteger(number)) {
        fail('--only requires a positive issue number');
    }
    return number;
}

function parseResumeApplyValue(value: string | undefined): 'ordinary' | 'conflicts' {
    if (value === undefined || value.startsWith('--')) {
        fail('missing value for --resume-apply');
    }
    const scope = value.trim();
    if (scope !== 'ordinary' && scope !== 'conflicts') {
        fail('--resume-apply must be ordinary or conflicts');
    }
    return scope;
}

function parseLimitValue(value: string | undefined): number {
    if (value === undefined || value.startsWith('--')) {
        fail('missing value for --limit');
    }
    const text = value.trim();
    if (!/^[1-9][0-9]*$/.test(text)) {
        fail('--limit requires a positive integer');
    }
    const number = Number(text);
    if (!Number.isSafeInteger(number)) {
        fail('--limit requires a positive integer');
    }
    return number;
}

export function parseMigrateStatusArgs(args: string[]): MigrateStatusArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return {
            help: true,
            apply: false,
            retireLabels: false,
            json: false,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
        };
    }
    const selected = new Set<string>();
    let legacyAllowlist: string | undefined;
    let only: number | undefined;
    let resumeApply: 'ordinary' | 'conflicts' | undefined;
    let limit: number | undefined;
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) {
            fail(`unknown option: ${String(arg)}\n${MIGRATE_STATUS_USAGE}`);
        }
        if (arg === '--legacy-allowlist') {
            if (selected.has(arg)) {
                fail('duplicate option: --legacy-allowlist');
            }
            selected.add(arg);
            legacyAllowlist = parseLegacyAllowlistValue(args[index + 1]);
            index += 1;
            continue;
        }
        if (arg === '--only') {
            if (selected.has(arg)) {
                fail('duplicate option: --only');
            }
            selected.add(arg);
            only = parseOnlyValue(args[index + 1]);
            index += 1;
            continue;
        }
        if (arg === '--resume-apply') {
            if (selected.has(arg)) {
                fail('duplicate option: --resume-apply');
            }
            selected.add(arg);
            resumeApply = parseResumeApplyValue(args[index + 1]);
            index += 1;
            continue;
        }
        if (arg === '--limit') {
            if (selected.has(arg)) {
                fail('duplicate option: --limit');
            }
            selected.add(arg);
            limit = parseLimitValue(args[index + 1]);
            index += 1;
            continue;
        }
        if (!MIGRATE_STATUS_BOOLEAN_FLAGS.has(arg)) {
            fail(`unknown option: ${arg}\n${MIGRATE_STATUS_USAGE}`);
        }
        if (selected.has(arg)) {
            fail(`duplicate option: ${arg}`);
        }
        selected.add(arg);
    }
    validateModeCombinations(selected, legacyAllowlist, only, resumeApply, limit);
    const apply = selected.has('--apply');
    const resolveActiveClaims = selected.has('--resolve-active-claims');
    const resolveReadyConflicts = selected.has('--resolve-ready-conflicts');
    const retireLabels = selected.has('--retire-labels');
    const result: MigrateStatusArgs = {
        help: false,
        apply,
        retireLabels,
        json: selected.has('--json'),
        resolveActiveClaims,
        resolveReadyConflicts,
    };
    if (legacyAllowlist !== undefined) {
        result.legacyAllowlist = legacyAllowlist;
    }
    if (only !== undefined) {
        result.only = only;
    }
    if (resumeApply !== undefined) {
        result.resumeApply = resumeApply;
    }
    if (limit !== undefined) {
        result.limit = limit;
    }
    return result;
}

function validateModeCombinations(
    selected: ReadonlySet<string>,
    legacyAllowlist: string | undefined,
    only: number | undefined,
    resumeApply: 'ordinary' | 'conflicts' | undefined,
    limit: number | undefined
): void {
    const apply = selected.has('--apply');
    const retireLabels = selected.has('--retire-labels');
    if (legacyAllowlist !== undefined && !apply) {
        fail('--legacy-allowlist requires --apply');
    }
    if (only !== undefined && !apply) {
        fail('--only requires --apply');
    }
    if (only !== undefined && (legacyAllowlist !== undefined || retireLabels)) {
        fail('--only cannot be combined with --legacy-allowlist or --retire-labels');
    }
    if (
        selected.has('--resolve-active-claims') &&
        (selected.has('--resolve-ready-conflicts') || legacyAllowlist !== undefined || retireLabels)
    ) {
        fail('--resolve-active-claims selects only the active-claim batch and cannot be combined with another batch');
    }
    validateResumeMode(selected, legacyAllowlist, only, resumeApply, limit);
}

function validateResumeMode(
    selected: ReadonlySet<string>,
    legacyAllowlist: string | undefined,
    only: number | undefined,
    resumeApply: 'ordinary' | 'conflicts' | undefined,
    limit: number | undefined
): void {
    const apply = selected.has('--apply');
    const retireLabels = selected.has('--retire-labels');
    if (resumeApply === undefined) {
        if (limit !== undefined) {
            fail('--limit requires --resume-apply');
        }
        return;
    }
    if (!apply) {
        fail('--resume-apply requires --apply');
    }
    if (limit === undefined) {
        fail('--resume-apply requires --limit');
    }
    if (
        only !== undefined ||
        selected.has('--resolve-active-claims') ||
        legacyAllowlist !== undefined ||
        retireLabels
    ) {
        fail(
            '--resume-apply cannot be combined with --only, --resolve-active-claims, --legacy-allowlist or --retire-labels'
        );
    }
    if (resumeApply === 'conflicts' && !selected.has('--resolve-ready-conflicts')) {
        fail('--resume-apply conflicts requires --resolve-ready-conflicts');
    }
    if (resumeApply === 'ordinary' && selected.has('--resolve-ready-conflicts')) {
        fail('--resume-apply ordinary cannot be combined with --resolve-ready-conflicts');
    }
}
