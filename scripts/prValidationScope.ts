import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { planPrLint } from './prLintPlan.ts';
import { parseChangedPaths, readCheckoutDiff } from './prValidationScopeCheckout.ts';
import { isRepositoryTooling } from './repositoryToolingPaths.ts';
import { REVIEW_TOOLING } from './reviewToolingScope.ts';
import { isVitestCollected } from './vitestCollectionPatterns.ts';

export { parseChangedPaths } from './prValidationScopeCheckout.ts';

const REVIEW_TOOLING_SPEC_ONLY = new Set([
    'deliveryRiskPlanLoss',
    'orchestratorReviewState',
    'recoverDeliveryLockGeneral',
    'recoverPublishReviewLockReceiptReplay',
    'threeRoleTransitions',
]);

const RELEASE_TOOLING_METADATA = new Set([
    'release/open-source-inventory.json',
    'release/dependency-license-proofs.json',
]);

const OPERATIONAL_PACKAGE_SCRIPTS = new Map([
    ['retarget:plan', 'node scripts/retargetCapabilitySnapshot.ts'],
    ['lane:cleanup', 'node scripts/cleanupLanesCli.ts'],
    ['lane:cleanup:install', 'node scripts/installCleanupLanes.ts'],
]);

export type ValidationPlan = {
    version: 1;
    profile: 'docs' | 'tooling' | 'broad';
    codeql: boolean;
    reasons: { path: string; reason: string }[];
};

function isDocumentation(path: string): boolean {
    const docs = path.startsWith('docs/');
    const markdownDoc = path.endsWith('.md') && (docs || path.startsWith('.agents/') || !path.includes('/'));
    return markdownDoc || (docs && path.endsWith('.png'));
}

/**
 * Vitest specs under src/ never reach the browser: the production dependency graph excludes them and
 * Playwright ignores them. Non-spec files under `__tests__/` are not matched, because a browser
 * harness page may load them.
 */
function isProductUnitSpec(path: string): boolean {
    return path.startsWith('src/') && isVitestCollected(path);
}

function needsCodeql(path: string): boolean {
    return (
        /\.(?:[cm]?[jt]sx?)$/.test(path) ||
        path.startsWith('.github/') ||
        /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json|\.gitleaks\.toml)$/.test(path)
    );
}

function isReviewTooling(path: string): boolean {
    if (RELEASE_TOOLING_METADATA.has(path)) {
        return true;
    }
    const source = /^scripts\/([A-Za-z]+)\.ts$/.exec(path)?.[1];
    if (source !== undefined) {
        return REVIEW_TOOLING.has(source);
    }
    const spec = /^scripts\/__tests__\/([A-Za-z0-9]+)\.spec\.ts$/.exec(path)?.[1];
    if (spec === undefined) {
        return false;
    }
    if (REVIEW_TOOLING_SPEC_ONLY.has(spec)) {
        return true;
    }
    return REVIEW_TOOLING.has(spec.replace(/\d+$/, ''));
}

function toolingReason(path: string, packageScriptOnly: boolean): string | null {
    if (path === 'package.json' && packageScriptOnly) {
        return 'known operational script route; security/static checks without end-to-end execution';
    }
    if (isReviewTooling(path)) {
        return 'known review tooling; security/static checks without end-to-end execution';
    }
    return null;
}

function packageHasModifiedStatus(diff: string): boolean {
    const fields = diff.split('\0');
    let modified = false;
    for (let index = 0; index < fields.length - 1;) {
        const status = fields[index++];
        const firstPath = fields[index++];
        const secondPath = status?.startsWith('R') || status?.startsWith('C') ? fields[index++] : undefined;
        if (firstPath !== 'package.json' && secondPath !== 'package.json') {
            continue;
        }
        if (modified || status !== 'M' || firstPath !== 'package.json') {
            return false;
        }
        modified = true;
    }
    return modified;
}

type PackageDocument = Record<string, unknown> & { scripts: Record<string, string> };

function readPackageBlob(revision: string): PackageDocument | null {
    const tree = execFileSync('git', ['ls-tree', revision, '--', 'package.json'], { encoding: 'utf8' });
    if (!/^100644 blob [a-f0-9]{40}\tpackage\.json\n$/.test(tree)) {
        return null;
    }
    const source = execFileSync('git', ['show', `${revision}:package.json`], {
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(source);
    if (
        source !== `${JSON.stringify(parsed, null, 4)}\n` ||
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
    ) {
        return null;
    }
    const scripts: unknown = (parsed as Record<string, unknown>).scripts;
    if (
        !scripts ||
        typeof scripts !== 'object' ||
        Array.isArray(scripts) ||
        Object.values(scripts).some((value) => typeof value !== 'string')
    ) {
        return null;
    }
    return parsed as PackageDocument;
}

function isOperationalPackageScriptChange(diff: string, base: string, head: string): boolean {
    if (!packageHasModifiedStatus(diff)) {
        return false;
    }
    try {
        const mergeBase = execFileSync('git', ['merge-base', base, head], { encoding: 'utf8' }).trim();
        if (!/^[a-f0-9]{40}$/.test(mergeBase)) {
            return false;
        }
        const basePackage = readPackageBlob(base);
        const before = readPackageBlob(mergeBase);
        const after = readPackageBlob(head);
        if (!basePackage || !before || !after || !isDeepStrictEqual(basePackage, before)) {
            return false;
        }
        const { scripts: oldScripts, ...oldFields } = before;
        const { scripts: newScripts, ...newFields } = after;
        if (!isDeepStrictEqual(oldFields, newFields)) {
            return false;
        }
        const changedKeys = Array.from(new Set([...Object.keys(oldScripts), ...Object.keys(newScripts)])).filter(
            (key) => oldScripts[key] !== newScripts[key]
        );
        return (
            changedKeys.length > 0 &&
            changedKeys.every((key) => {
                const allowed = OPERATIONAL_PACKAGE_SCRIPTS.get(key);
                return (
                    allowed !== undefined &&
                    (oldScripts[key] === undefined || oldScripts[key] === allowed) &&
                    (newScripts[key] === undefined || newScripts[key] === allowed)
                );
            })
        );
    } catch {
        return false;
    }
}

type PathSelection = { profile: ValidationPlan['profile']; reason: string };

function pathSelection(path: string, packageScriptOnly: boolean): PathSelection {
    if (isDocumentation(path)) {
        return { profile: 'docs', reason: 'documentation; no code validation' };
    }
    const reason = toolingReason(path, packageScriptOnly);
    if (reason !== null) {
        return { profile: 'tooling', reason };
    }
    if (isRepositoryTooling(path)) {
        return { profile: 'broad', reason: 'repository tooling; broad validation' };
    }
    if (isProductUnitSpec(path)) {
        return { profile: 'broad', reason: 'unit test source; broad validation' };
    }
    return { profile: 'broad', reason: 'product, shared, deleted, renamed, or unclassified path; broad validation' };
}

function broaderProfile(
    current: ValidationPlan['profile'],
    next: ValidationPlan['profile']
): ValidationPlan['profile'] {
    if (current === 'broad' || next === 'broad') {
        return 'broad';
    }
    return current === 'tooling' || next === 'tooling' ? 'tooling' : 'docs';
}

export function selectValidationPlan(paths: readonly string[], packageScriptOnly = false): ValidationPlan {
    if (paths.length === 0) {
        throw new Error('Changed path list is empty');
    }
    const reasons: ValidationPlan['reasons'] = [];
    let codeql = false;
    let profile: ValidationPlan['profile'] = 'docs';
    for (const path of paths) {
        const selection = pathSelection(path, packageScriptOnly);
        reasons.push({ path, reason: selection.reason });
        codeql ||= needsCodeql(path);
        profile = broaderProfile(profile, selection.profile);
    }
    return { version: 1, profile, codeql, reasons };
}

function main(): void {
    if (process.argv[2] !== 'plan') {
        throw new Error('Expected plan');
    }
    const { BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output } = process.env;
    if (!base || !head || !/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head) || !output) {
        throw new Error('Plan requires immutable base/head SHAs and GITHUB_OUTPUT');
    }
    const root = process.cwd();
    const integration = readCheckoutDiff(root, base, head);
    const { checkout, firstParent, diff } = integration;
    const paths = parseChangedPaths(diff);
    const packageScriptOnly =
        paths.includes('package.json') && isOperationalPackageScriptChange(diff, firstParent, checkout);
    console.log(
        JSON.stringify({ eventBase: base, candidateHead: head, integrationFirstParent: firstParent, checkout })
    );
    const plan = selectValidationPlan(paths, packageScriptOnly);
    const lint = planPrLint(root, head, integration);
    const manifest = { ...plan, lint };
    writeFileSync('pr-validation-scope.json', `${JSON.stringify(manifest, null, 2)}\n`);
    appendFileSync(output, `profile=${plan.profile}\ncodeql=${plan.codeql}\nlint=${JSON.stringify(lint)}\n`);
    console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
