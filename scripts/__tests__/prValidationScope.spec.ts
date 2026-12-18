import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseChangedPaths, selectValidationPlan } from '../prValidationScope';

// Synchronous Git fixture and planner child-process work can exceed Vitest's 5000 ms default on shared CI runners.
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;

// Pull requests run no end-to-end test, so the planner only chooses a validation profile and
// whether CodeQL runs. No path selects a browser suite, whatever it touches.
const PRODUCT_PATHS = [
    'src/modules/Tuner/presentations/views/TunerPanel.tsx',
    'src/modules/AudioRendering/presentations/views/ExportDialog.tsx',
    'src/app/bootstrap.ts',
    'public/concrete-pulse.png',
    'crates/daw-engine/src/lib.rs',
];
const BROWSER_HARNESS_PATHS = [
    'tests/e2e/tuner.spec.ts',
    'tests/e2e/chosenProjectDirectory.ts',
    'playwright.config.ts',
    'scripts/e2eServerIdentity.ts',
];
const REVIEW_HELPER_STEMS = [
    'resolveThread',
    'reviewDossierChain',
    'reviewPublicationBinding',
    'reviewStructuralAdmission',
    'rulesetHardening',
    'retargetCapabilityPlan',
    'retargetCapabilitySnapshot',
];
const REVIEW_SPEC_ONLY_STEMS = [
    'deliveryRiskPlanLoss',
    'orchestratorReviewState',
    'recoverDeliveryLockGeneral',
    'recoverPublishReviewLockReceiptReplay',
    'threeRoleTransitions',
];
const RELEASE_METADATA = ['release/open-source-inventory.json', 'release/dependency-license-proofs.json'];
// The tooling unit suite excludes these specs, so they and every script they reach must plan broad.
const RESOURCE_GUARD_SPECS = [
    'scripts/__tests__/resourceGuard.spec.ts',
    'scripts/__tests__/resourceGuardStorage.spec.ts',
    'scripts/__tests__/resourceGuardShowOutput.spec.ts',
];

const folders: string[] = [];
const callerTrace2Event = process.env.GIT_TRACE2_EVENT;

function temporaryRoot(): string {
    const folder = mkdtempSync(join(tmpdir(), 'pr-validation-scope-'));
    folders.push(folder);
    return folder;
}

function cleanupTemporaryRoots(remove: typeof rmSync = rmSync): void {
    try {
        for (const folder of folders.splice(0)) {
            remove(folder, { recursive: true, force: true });
        }
    } finally {
        vi.unstubAllEnvs();
    }
}

afterEach(() => cleanupTemporaryRoots());

beforeEach(() => {
    vi.stubEnv('GIT_TRACE2_EVENT', '0');
});

describe('required validation plan', () => {
    it('carries no browser decision in the plan', () => {
        const plan = selectValidationPlan(['src/app/bootstrap.ts']);
        expect(Object.keys(plan).sort()).toEqual(['codeql', 'profile', 'reasons', 'version']);
    });

    it('runs no code validation for documentation and no security analysis', () => {
        expect(selectValidationPlan(['docs/06-testing.md', 'AGENTS.md'])).toMatchObject({
            profile: 'docs',
            codeql: false,
        });
    });

    it('treats documentation PNGs as docs and every other image as product', () => {
        expect(selectValidationPlan(['README.md', 'docs/concrete-pulse.png'])).toMatchObject({
            profile: 'docs',
            codeql: false,
        });
        for (const path of [
            'public/concrete-pulse.png',
            'docs-lookalike/concrete-pulse.png',
            'concrete-pulse.png',
            'docs/concrete-pulse.svg',
            'docs/concrete-pulse.PNG',
        ]) {
            expect(selectValidationPlan([path]).profile, path).toBe('broad');
        }
    });

    it.each(PRODUCT_PATHS)('validates product path %s broadly', (path) => {
        expect(selectValidationPlan([path]).profile).toBe('broad');
    });

    it.each(BROWSER_HARNESS_PATHS)('validates the browser harness path %s broadly, without a browser run', (path) => {
        const plan = selectValidationPlan([path]);
        expect(plan.profile).toBe('broad');
        expect(plan).not.toHaveProperty('browser');
        expect(plan).not.toHaveProperty('matrix');
    });

    it('keeps a unit spec under src on broad validation', () => {
        expect(selectValidationPlan(['src/modules/Tuner/useCases/__tests__/tune.spec.ts'])).toMatchObject({
            profile: 'broad',
            codeql: true,
        });
    });

    it('keeps known review tooling security checked in the tooling profile', () => {
        expect(
            selectValidationPlan(['scripts/publishReview.ts', 'scripts/__tests__/reviewDossier.spec.ts'])
        ).toMatchObject({ profile: 'tooling', codeql: true });
    });

    it.each(REVIEW_HELPER_STEMS)('admits exact review helper source and matching spec %s', (stem) => {
        for (const path of [`scripts/${stem}.ts`, `scripts/__tests__/${stem}.spec.ts`]) {
            expect(selectValidationPlan([path]), path).toMatchObject({ profile: 'tooling', codeql: true });
        }
    });

    it('admits only the exact structural-admission helper paths and keeps mixed or unknown edits broad', () => {
        const helperPaths = [
            'scripts/reviewStructuralAdmission.ts',
            'scripts/__tests__/reviewStructuralAdmission.spec.ts',
        ];
        expect(selectValidationPlan(helperPaths)).toMatchObject({ profile: 'tooling', codeql: true });
        for (const path of [
            'scripts/reviewStructuralAdmissionFuture.ts',
            'scripts/__tests__/reviewStructuralAdmissionFuture.spec.ts',
            'src/modules/Arrangement/presentations/views/Timeline.tsx',
        ]) {
            expect(selectValidationPlan([...helperPaths, path]), path).toMatchObject({
                profile: 'broad',
                codeql: true,
            });
        }
    });

    it('keeps the planner and its owning spec in the Node tooling suite', () => {
        expect(
            selectValidationPlan([
                'scripts/prValidationScope.ts',
                'scripts/prValidationScopeCheckout.ts',
                'scripts/__tests__/prValidationScope.spec.ts',
            ])
        ).toMatchObject({ profile: 'tooling', codeql: true });
    });

    it.each(REVIEW_SPEC_ONLY_STEMS)('admits the review-only spec %s but not a same-named source', (stem) => {
        expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`])).toMatchObject({
            profile: 'tooling',
            codeql: true,
        });
        expect(selectValidationPlan([`scripts/${stem}.ts`]).profile).toBe('broad');
    });

    it.each(['recoverDeliveryLock3437', 'recoverPublishReviewLock5008'])(
        'admits terminal-decimal review incident spec %s but not its source',
        (stem) => {
            expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`])).toMatchObject({
                profile: 'tooling',
                codeql: true,
            });
            expect(selectValidationPlan([`scripts/${stem}.ts`]).profile).toBe('broad');
        }
    );

    it('records a reason for every path, in input order', () => {
        const paths = ['README.md', 'scripts/reviewRepair.ts', 'src/app/bootstrap.ts'];
        expect(selectValidationPlan(paths).reasons.map((entry) => entry.path)).toEqual(paths);
    });

    it.each(RELEASE_METADATA)('keeps release metadata %s narrow', (path) => {
        expect(selectValidationPlan([path])).toMatchObject({ profile: 'tooling', codeql: false });
    });

    it('keeps release metadata narrow beside review helpers, with CodeQL for TypeScript', () => {
        expect(selectValidationPlan([...RELEASE_METADATA, 'scripts/reviewRepair.ts'])).toMatchObject({
            profile: 'tooling',
            codeql: true,
        });
    });

    it('keeps release metadata broad beside a product or unknown path', () => {
        for (const path of ['public/wasm/daw_dsp_bg.wasm', 'release/unknown.json', 'vite.config.ts']) {
            expect(selectValidationPlan([...RELEASE_METADATA, path]).profile, path).toBe('broad');
        }
    });

    it.each(RESOURCE_GUARD_SPECS)('keeps the resource guard spec %s off the tooling profile', (path) => {
        expect(selectValidationPlan([path]).profile).toBe('broad');
    });

    it('keeps mixed docs, tooling and product paths broad', () => {
        expect(selectValidationPlan(['README.md', 'scripts/reviewRepair.ts', 'src/app/bootstrap.ts'])).toMatchObject({
            profile: 'broad',
            codeql: true,
        });
        expect(selectValidationPlan(['README.md', 'scripts/reviewRepair.ts']).profile).toBe('tooling');
    });

    it('reserves CodeQL for executable JS/TS and security configuration', () => {
        expect(selectValidationPlan(['public/concrete-pulse.png']).codeql).toBe(false);
        expect(selectValidationPlan(['crates/daw-engine/src/lib.rs']).codeql).toBe(false);
        for (const path of [
            'src/app/bootstrap.ts',
            'scripts/foo.mjs',
            '.github/workflows/validation.yml',
            'package.json',
            'pnpm-lock.yaml',
            'tsconfig.json',
            '.gitleaks.toml',
        ]) {
            expect(selectValidationPlan([path]).codeql, path).toBe(true);
        }
    });

    it('keeps a package.json change broad unless the caller proved it an operational script route', () => {
        expect(selectValidationPlan(['package.json'])).toMatchObject({ profile: 'broad', codeql: true });
        expect(selectValidationPlan(['package.json'], true)).toMatchObject({ profile: 'tooling', codeql: true });
    });

    it('keeps either side of a rename in the classification', () => {
        const toProduct = parseChangedPaths('R100\0docs/a.md\0src/a.ts\0');
        expect(selectValidationPlan(toProduct).profile).toBe('broad');
        const fromProduct = parseChangedPaths('R100\0src/a.ts\0docs/a.md\0');
        expect(selectValidationPlan(fromProduct).profile).toBe('broad');
        const deleted = parseChangedPaths('D\0scripts/e2eServerIdentity.ts\0');
        expect(selectValidationPlan(deleted).profile).toBe('broad');
    });

    it('rejects an empty change list instead of reducing validation', () => {
        expect(() => selectValidationPlan([])).toThrow('Changed path list is empty');
    });

    it('rejects malformed diff records instead of treating them as no changes', () => {
        expect(() => parseChangedPaths('M')).toThrow();
        expect(() => parseChangedPaths('')).toThrow();
    });
});

describe('required validation plan command', () => {
    function plan(root: string, base: string, head: string): Record<string, unknown> {
        const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: join(root, 'github-output') },
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as Record<string, unknown>;
    }

    it(
        'writes the profile and CodeQL outputs and never a browser output',
        () => {
            const root = temporaryRoot();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'docs'), { recursive: true });
            appendFileSync(join(root, '.gitignore'), 'github-output\npr-validation-scope.json\n');
            writeFileSync(join(root, 'tests/e2e/tuner.spec.ts'), 'export const a = 1;\n');
            writeFileSync(join(root, 'docs/a.md'), '# a\n');
            writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('init', '-q', '-b', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Scope test');
            git('add', '.');
            git('commit', '-q', '-m', 'base');
            const base = git('rev-parse', 'HEAD');

            git('checkout', '-q', '-b', 'docs');
            writeFileSync(join(root, 'docs/a.md'), '# b\n');
            git('commit', '-q', '-am', 'docs change');
            const docs = plan(root, base, git('rev-parse', 'HEAD'));
            expect(docs).toMatchObject({ version: 1, profile: 'docs', codeql: false });
            const output = readFileSync(join(root, 'github-output'), 'utf8');
            expect(output).toMatch(/^profile=docs\ncodeql=false\nlint=/u);
            expect(output).not.toMatch(/browser|matrix/u);

            git('checkout', '-q', 'main');
            git('checkout', '-q', '-b', 'e2e');
            writeFileSync(join(root, 'tests/e2e/tuner.spec.ts'), 'export const a = 2;\n');
            git('commit', '-q', '-am', 'e2e change');
            const e2e = plan(root, base, git('rev-parse', 'HEAD'));
            expect(e2e).toMatchObject({ profile: 'broad', codeql: true });
            expect(e2e).not.toHaveProperty('matrix');
            expect(e2e).not.toHaveProperty('browser');
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it('refuses any mode other than plan', () => {
        const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'run'], {
            encoding: 'utf8',
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('Expected plan');
    });

    it(
        'disables inherited Trace2 for disposable Git fixture children',
        () => {
            const root = temporaryRoot();
            execFileSync('git', ['init', '--quiet'], { cwd: root });

            const result = spawnSync('git', ['-c', 'alias.trace2probe=!printf %s "$GIT_TRACE2_EVENT"', 'trace2probe'], {
                cwd: root,
                encoding: 'utf8',
            });

            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toBe('0');
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it('restores the caller Trace2 setting and propagates cleanup errors', () => {
        const root = temporaryRoot();
        const cleanupError = new Error('fixture cleanup failed');

        try {
            expect(() =>
                cleanupTemporaryRoots(() => {
                    throw cleanupError;
                })
            ).toThrow(cleanupError);
            expect(process.env.GIT_TRACE2_EVENT).toBe(callerTrace2Event);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
