import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
    findQualityBudgetGrowth,
    parseConfiguredQualityRules,
    parseQualityBudget,
    QUALITY_BUDGET,
    QUALITY_CONFIG,
    readQualityBudget,
} from './lintQualityBudget.ts';
import {
    describeSizeBaselineGrowth,
    findRecordedSizeCeilingFindings,
    findSizeBaselineGrowth,
    GENERATED_SIZE_EXEMPTIONS,
    parseSizeBaselineFilesText,
    parseNativeSizeBaseline,
    readNativeSizeBaseline,
    SIZE_PLUGIN_CONFIG_PATH,
    parseSizeCeilingsText,
    SIZE_CEILINGS_PATH,
} from './lintSizeCeilings.ts';
import { findRecordedRustSizeCeilingFindings, rustSizeBaselineFindings } from './rustSizeCeilings.ts';

const BASE_REF = 'refs/remotes/origin/main';
const BASELINE_PATH = 'eslint.size-baseline.mjs';
const NATIVE_CONFIG = '.oxlintrc.json';
const COMPLEXITY_RULE = 'eslint/complexity';
function git(root: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
    });
}

function resolveMergeBase(root: string, readGit: typeof git): string {
    try {
        readGit(root, ['rev-parse', '--verify', '--quiet', BASE_REF]);
    } catch {
        throw new Error(
            `${BASE_REF} is missing; fetch origin/main with full history so the size baseline can be compared.`
        );
    }
    try {
        return readGit(root, ['merge-base', 'HEAD', BASE_REF]).trim();
    } catch {
        throw new Error(`no merge base between HEAD and ${BASE_REF}; fetch full history.`);
    }
}

function resolveExplicitBase(root: string, revision: string, readGit: typeof git): string {
    const requested = revision.trim();
    if (requested === '') {
        throw new Error('SOURDAW_SIZE_BASELINE_BASE must name a commit, but it is empty.');
    }
    let base: string;
    try {
        base = readGit(root, ['rev-parse', '--verify', '--quiet', `${requested}^{commit}`]).trim();
    } catch {
        throw new Error(`SOURDAW_SIZE_BASELINE_BASE ${JSON.stringify(requested)} does not resolve to a commit.`);
    }
    if (base === '') {
        throw new Error(`SOURDAW_SIZE_BASELINE_BASE ${JSON.stringify(requested)} does not resolve to a commit.`);
    }
    const head = readGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    if (base === head) {
        throw new Error(
            `SOURDAW_SIZE_BASELINE_BASE ${JSON.stringify(requested)} must be a strict ancestor of HEAD, but it resolves to HEAD.`
        );
    }
    try {
        readGit(root, ['merge-base', '--is-ancestor', base, head]);
    } catch {
        throw new Error(
            `SOURDAW_SIZE_BASELINE_BASE ${JSON.stringify(requested)} (${base}) is not an ancestor of HEAD.`
        );
    }
    return base;
}

function resolveBase(root: string, explicitBase: string | undefined, readGit: typeof git = git): string {
    if (explicitBase === undefined) {
        return resolveMergeBase(root, readGit);
    }
    return resolveExplicitBase(root, explicitBase, readGit);
}

function resolveAdvisoryBase(root: string, explicitBase: string | undefined, readGit: typeof git): string {
    if (readGit(root, ['rev-parse', '--is-shallow-repository']) !== 'false\n') {
        throw new Error('shallow ancestry cannot establish the advisory base');
    }
    if (explicitBase !== undefined) {
        return resolveBase(root, explicitBase, readGit);
    }
    const bases = readGit(root, ['merge-base', '--all', 'HEAD', BASE_REF]);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/u.test(bases)) {
        throw new Error('expected exactly one complete advisory merge base');
    }
    return bases.trim();
}

function existsAtCommit(root: string, commit: string, path: string): boolean {
    return git(root, ['ls-tree', '--name-only', commit, '--', path]).trim() !== '';
}

/** A ceilings file absent on a side reads as an empty ledger; any other read or parse failure still throws. */
function readBaseCeilings(root: string, mergeBase: string): Record<string, number> {
    if (!existsAtCommit(root, mergeBase, SIZE_CEILINGS_PATH)) {
        return {};
    }
    return parseSizeCeilingsText(git(root, ['show', `${mergeBase}:${SIZE_CEILINGS_PATH}`]));
}

function readHeadCeilings(root: string): Record<string, number> {
    const path = resolve(root, SIZE_CEILINGS_PATH);
    return existsSync(path) ? parseSizeCeilingsText(readFileSync(path, 'utf8')) : {};
}

function readBaseBaselineFiles(root: string, mergeBase: string): string[] {
    if (existsAtCommit(root, mergeBase, BASELINE_PATH)) {
        return parseSizeBaselineFilesText(git(root, ['show', `${mergeBase}:${BASELINE_PATH}`]));
    }
    return parseNativeSizeBaseline(git(root, ['show', `${mergeBase}:${SIZE_PLUGIN_CONFIG_PATH}`]));
}

function sizeBaselineFindings(root: string, comparisonBase: string): string[] {
    const baseFiles = readBaseBaselineFiles(root, comparisonBase);
    const headFiles = readNativeSizeBaseline(root);
    const growth = findSizeBaselineGrowth(
        { baselineFiles: baseFiles, ceilings: readBaseCeilings(root, comparisonBase) },
        { baselineFiles: headFiles, ceilings: readHeadCeilings(root) },
        // CI runs the head's own script, so its declared exemptions are the head tree's.
        GENERATED_SIZE_EXEMPTIONS.map((exemption) => exemption.path)
    );
    return describeSizeBaselineGrowth(growth);
}

/** Compares the current native warning list with the default origin/main merge base or an explicit base commit. */
export function checkSizeBaselineShrinks(root: string, explicitBase?: string): string[] {
    return sizeBaselineFindings(root, resolveBase(root, explicitBase));
}

/** Compares head `scripts/rustSizeCeilings.json` with the default origin/main merge base or an explicit base commit. */
export function checkRustSizeBaselineShrinks(root: string, explicitBase?: string): string[] {
    return rustSizeBaselineFindings(root, resolveBase(root, explicitBase));
}

function trackedPaths(root: string, commit: string): string[] {
    return git(root, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean);
}

function qualityBudgetSeed(root: string, mergeBase: string) {
    const configPath = resolve(root, QUALITY_CONFIG);
    if (!existsSync(configPath)) {
        return undefined;
    }
    const { errors } = parseConfiguredQualityRules(readFileSync(configPath, 'utf8'), QUALITY_CONFIG);
    let baseConfig = '{}';
    if (existsAtCommit(root, mergeBase, QUALITY_CONFIG)) {
        baseConfig = git(root, ['show', `${mergeBase}:${QUALITY_CONFIG}`]);
    }
    const { present } = parseConfiguredQualityRules(baseConfig, `${mergeBase}:${QUALITY_CONFIG}`);
    const rules = new Set<string>();
    for (const rule of errors) {
        if (!present.has(rule)) {
            rules.add(rule);
        }
    }
    if (rules.size === 0) {
        return undefined;
    }
    const modified = new Set(git(root, ['diff', '--name-only', '--no-renames', '-z', mergeBase, '--']).split('\0'));
    const files = new Set(trackedPaths(root, mergeBase).filter((file) => !modified.has(file)));
    return { rules, files };
}

async function qualityBudgetFindings(root: string, comparisonBase: string): Promise<string[]> {
    const head = readQualityBudget(root);
    if (!existsAtCommit(root, comparisonBase, QUALITY_BUDGET)) {
        const basePaths = new Set(trackedPaths(root, comparisonBase));
        const findings: string[] = [];
        for (const file of head.keys()) {
            if (!basePaths.has(file)) {
                findings.push(`${file}: cannot seed a lint quality budget for a path absent at the merge base.`);
            }
        }
        return findings;
    }
    const base = parseQualityBudget(
        git(root, ['show', `${comparisonBase}:${QUALITY_BUDGET}`]),
        `${comparisonBase}:${QUALITY_BUDGET}`
    );
    const findings = findQualityBudgetGrowth(base, head, qualityBudgetSeed(root, comparisonBase));
    const revision = git(root, ['rev-parse', 'HEAD']).trim();
    const modified = git(root, [
        'diff',
        '--name-only',
        '--no-renames',
        '--diff-filter=M',
        '-z',
        comparisonBase,
        revision,
        '--',
    ]);
    const files = modified.split('\0').filter((path) => /\.tsx?$/.test(path) && base.get(path)?.has(COMPLEXITY_RULE));
    const pairs = files
        .map((path) => ({
            path,
            base: git(root, ['show', `${comparisonBase}:${path}`]),
            head: git(root, ['show', `${revision}:${path}`]),
        }))
        .filter(({ base: previous, head: current }) => previous !== current);
    if (pairs.length === 0) {
        return findings;
    }
    const config = git(root, ['show', `${revision}:${QUALITY_CONFIG}`]);
    const { findComplexityGrowth } = await import('./lintComplexityGrowth.ts');
    return [...findings, ...findComplexityGrowth(config, pairs)];
}

/** Quality counts only shrink after activation, and matched over-cap functions cannot grow more complex. */
export async function checkQualityBudgetShrinks(root: string, explicitBase?: string): Promise<string[]> {
    return qualityBudgetFindings(root, resolveBase(root, explicitBase));
}

/**
 * Whether `moduleUrl` is the script node was started with. The URL is built from the real path, never by
 * interpolating into `file://`, so a `#` or `%` in the checkout path or a symlinked entry still matches.
 */
export function isEntryModule(moduleUrl: string, entry: string | undefined): boolean {
    return entry !== undefined && moduleUrl === pathToFileURL(realpathSync(entry)).href;
}

export async function runSizeBaselineCheck(
    root: string,
    explicitBase?: string,
    reportFileSizeGrowth = false
): Promise<number> {
    try {
        const base = resolveBase(root, explicitBase);
        const nativeAtBase = existsAtCommit(root, base, NATIVE_CONFIG);
        const nativeAtHead = existsSync(resolve(root, NATIVE_CONFIG));
        if (!nativeAtBase && nativeAtHead) {
            throw new Error(`${NATIVE_CONFIG}: absent at merge base; cannot verify exemptions.`);
        }
        let nativeFindings: string[] = [];
        if (nativeAtBase) {
            const { findNativeExceptionGrowth } = await import('./lintNativeExceptionGrowth.ts');
            nativeFindings = findNativeExceptionGrowth(
                git(root, ['show', `${base}:${NATIVE_CONFIG}`]),
                readFileSync(resolve(root, NATIVE_CONFIG), 'utf8')
            );
        }
        const findings = [
            ...sizeBaselineFindings(root, base),
            ...findRecordedSizeCeilingFindings(root),
            ...rustSizeBaselineFindings(root, base),
            ...findRecordedRustSizeCeilingFindings(root),
            ...(await qualityBudgetFindings(root, base)),
            ...nativeFindings,
        ];
        if (findings.length > 0) {
            process.stderr.write(`${findings.join('\n')}\n`);
            return 1;
        }
        if (reportFileSizeGrowth) {
            try {
                const { readAdvisoryGit, reportFileSizeGrowth } = await import('./fileSizeRatchet.ts');
                const readGit = (cwd: string, args: string[]) => readAdvisoryGit(cwd, args).toString('utf8');
                const advisoryBase = resolveAdvisoryBase(root, explicitBase, readGit);
                const head = readGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
                process.stdout.write(`${reportFileSizeGrowth(root, advisoryBase, head).join('\n')}\n`);
            } catch (error) {
                process.stderr.write(
                    `File size advisory unavailable: ${error instanceof Error ? error.message : String(error)}\n`
                );
            }
        }
        process.stdout.write('Size and lint quality baselines only shrink against the merge base.\n');
        return 0;
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }
}

if (isEntryModule(import.meta.url, process.argv[1])) {
    const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
    process.exitCode = await runSizeBaselineCheck(
        root,
        process.env.SOURDAW_SIZE_BASELINE_BASE,
        process.argv.includes('--report-file-size-growth')
    );
}
