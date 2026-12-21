import { fail } from './prContract.ts';

export const MIGRATE_STATUS_USAGE =
    'usage: pnpm issue:migrate-status [--apply] [--resolve-active-claims] [--only <issue>] [--resolve-ready-conflicts] [--legacy-allowlist <path>] [--retire-labels] [--json]';

export type MigrateStatusArgs = {
    help: boolean;
    apply: boolean;
    retireLabels: boolean;
    json: boolean;
    resolveActiveClaims: boolean;
    resolveReadyConflicts: boolean;
    legacyAllowlist?: string;
    only?: number;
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
        if (!MIGRATE_STATUS_BOOLEAN_FLAGS.has(arg)) {
            fail(`unknown option: ${arg}\n${MIGRATE_STATUS_USAGE}`);
        }
        if (selected.has(arg)) {
            fail(`duplicate option: ${arg}`);
        }
        selected.add(arg);
    }
    validateModeCombinations(selected, legacyAllowlist, only);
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
    return result;
}

function validateModeCombinations(
    selected: ReadonlySet<string>,
    legacyAllowlist: string | undefined,
    only: number | undefined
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
}
