import { execFileSync, spawnSync } from 'node:child_process';
import {
    appendFileSync,
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseChangedPaths, selectValidationPlan } from '../prValidationScope';

// Synchronous Git fixture and planner child-process work can exceed Vitest's 5000 ms default on shared CI runners.
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;
const IMMUTABLE_PACKAGE_ROUTES_TIMEOUT_MS = 60_000;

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
        return readManifest(root);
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

    const planPath = resolve('scripts/prValidationScope.ts');
    function runPlan(root: string, base: string, head: string, output: string) {
        writeFileSync(output, '');
        return spawnSync(process.execPath, [planPath, 'plan'], {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
        });
    }
    function readManifest(root: string): Record<string, unknown> {
        const parsed: unknown = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('validation manifest is not an object');
        }
        return Object.fromEntries(Object.entries(parsed));
    }
    function readLintOutput(output: string): unknown {
        const line = /^lint=(.*)$/mu.exec(readFileSync(output, 'utf8'))?.[1];
        if (line === undefined) {
            throw new Error('plan wrote no lint output');
        }
        return JSON.parse(line);
    }

    it(
        'emits exact integration lint targets and falls back for an unproven edit',
        () => {
            const root = temporaryRoot();
            const native = 'crates/daw-engine/src/probe.rs';
            const spec = 'src/modules/Tuner/__tests__/probe.spec.ts';
            const before = "import { expect, it } from 'vitest';\nit('probe', () => { expect(1).toBe(1); });\n";
            const after = before.replace('expect(1).toBe(1)', 'expect(2).toBe(2)');
            const write = (path: string, source: string) => {
                mkdirSync(dirname(join(root, path)), { recursive: true });
                writeFileSync(join(root, path), source);
            };
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            const commit = (message: string) => {
                git('add', '.');
                git('commit', '-qm', message);
                return git('rev-parse', 'HEAD');
            };
            git('init', '-qb', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Lint scope');
            write('.gitignore', 'github-output\npr-validation-scope.json\n');
            write('tests/e2e/README.md', '# Empty inventory\n');
            write(native, 'fn original() {}\n');
            write(spec, before);
            const base = commit('base');
            write('scripts/onMain.ts', 'export const baseOnly = 1;\n');
            commit('advance main');
            const output = join(root, 'github-output');
            const plan = (head: string, codeql: boolean) => {
                const result = runPlan(root, base, head, output);
                expect(result.status, result.stderr).toBe(0);
                const manifest = readManifest(root);
                expect(readFileSync(output, 'utf8')).toMatch(
                    new RegExp(`^profile=broad\\ncodeql=${codeql}\\nlint=\\{.*\\}\\n$`, 'u')
                );
                expect(readLintOutput(output)).toEqual(manifest.lint);
                return manifest.lint;
            };
            const cases: [name: string, path: string, source: string, expected: { mode: string; files?: string[] }][] =
                [
                    ['native', native, 'fn changed() {}\n', { mode: 'rust-only' }],
                    ['body', spec, after, { mode: 'files', files: [spec] }],
                    ['outside', spec, `${after}export const outside = 1;\n`, { mode: 'full' }],
                    [
                        'dependency',
                        spec,
                        after.replace('expect(2)', "void import('./other'); expect(2)"),
                        { mode: 'full' },
                    ],
                    ['config', '.oxlintrc.json', '{}\n', { mode: 'full' }],
                    ['global', spec, after.replace("import { expect, it } from 'vitest';\n", ''), { mode: 'full' }],
                    ['syntax', spec, after.replace('expect(2)', 'const = 2; expect(2)'), { mode: 'full' }],
                ];
            for (const [name, path, source, expected] of cases) {
                git('checkout', '-qb', name, base);
                write(path, source);
                const head = commit(name);
                expect(plan(head, path.endsWith('.ts')), `${name} without an integration checkout`).toEqual({
                    mode: 'full',
                });
                git('checkout', '-qb', `integration-${name}`, 'main');
                git('merge', '-q', '--no-ff', '-m', name, head);
                const checkout = git('rev-parse', 'HEAD');
                expect(plan(head, path.endsWith('.ts')), name).toEqual(
                    expected.mode === 'full' ? expected : { ...expected, checkout }
                );
            }
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'plans a verified integration from its first parent and refuses an unverified checkout',
        () => {
            const root = temporaryRoot();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'scripts'), { recursive: true });
            mkdirSync(join(root, 'src/app'), { recursive: true });
            appendFileSync(join(root, '.gitignore'), 'github-output\npr-validation-scope.json\n');
            writeFileSync(join(root, 'tests/e2e/undo.spec.ts'), 'export const undo = 0;\n');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), 'export const claim = 0;\n');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 0;\n');
            const writePackage = (route: boolean, dependency: string) =>
                writeFileSync(
                    join(root, 'package.json'),
                    `${JSON.stringify(
                        {
                            name: 'integration-fixture',
                            scripts: route ? { 'retarget:plan': 'node scripts/retargetCapabilitySnapshot.ts' } : {},
                            dependencies: { fixture: dependency },
                        },
                        null,
                        4
                    )}\n`
                );
            writePackage(false, '0');
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('init', '-q', '-b', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Scope test');
            git('add', '.');
            git('commit', '-q', '-m', 'base');
            const base = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'candidate');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), 'export const claim = 1;\n');
            writePackage(true, '0');
            git('add', '.');
            git('commit', '-q', '-m', 'tooling candidate');
            const head = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 1;\n');
            writePackage(false, '1');
            git('add', '.');
            git('commit', '-q', '-m', 'concurrent product');
            git('merge', '-q', '--no-ff', '-m', 'integration', 'candidate');
            const output = join(root, 'github-output');
            const result = runPlan(root, base, head, output);
            expect(result.status, result.stderr).toBe(0);
            expect(readManifest(root)).toMatchObject({
                profile: 'tooling',
                codeql: true,
                reasons: [{ path: 'package.json' }, { path: 'scripts/claimTrackerIssue.ts' }],
            });
            const firstParent = git('rev-parse', 'HEAD^1');
            expect(result.stdout).toContain(
                JSON.stringify({
                    eventBase: base,
                    candidateHead: head,
                    integrationFirstParent: firstParent,
                    checkout: git('rev-parse', 'HEAD'),
                })
            );
            for (const invalidHead of [base, firstParent]) {
                const wrongParent = runPlan(root, base, invalidHead, output);
                expect(wrongParent.status).toBe(1);
                expect(wrongParent.stderr).toContain('not a two-parent merge of the candidate head');
            }
            const unrelatedBase = runPlan(root, head, head, output);
            expect(unrelatedBase.status).toBe(1);
            expect(unrelatedBase.stderr).toContain('first parent does not descend from the event base');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), '// uncommitted tracked edit\n');
            const dirty = runPlan(root, base, head, output);
            expect(dirty.status).toBe(1);
            expect(dirty.stderr).toContain('dirty tracked inputs');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), 'export const claim = 1;\n');
            writeFileSync(join(root, 'tests/e2e/untracked.spec.ts'), 'export const untracked = 1;\n');
            const dirtyInventory = runPlan(root, base, head, output);
            expect(dirtyInventory.status).toBe(1);
            expect(dirtyInventory.stderr).toContain('uncommitted inventory or graph inputs');
            rmSync(join(root, 'tests/e2e/untracked.spec.ts'));
            const recovered = runPlan(root, base, head, output);
            expect(recovered.status, recovered.stderr).toBe(0);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'admits only immutable known package script route changes',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            const packagePath = join(root, 'package.json');
            const output = join(root, 'output');
            const packageText = (scripts: Record<string, string>, fields: Record<string, unknown> = {}) =>
                `${JSON.stringify({ name: 'scope-fixture', scripts, ...fields }, null, 4)}\n`;
            const known = {
                test: 'node scripts/other.ts',
                'retarget:plan': 'node scripts/retargetCapabilitySnapshot.ts',
                'lane:cleanup': 'node scripts/cleanupLanesCli.ts',
                'lane:cleanup:install': 'node scripts/installCleanupLanes.ts',
            };
            const baseline = { test: 'node scripts/other.ts' };
            const writePackage = (contents: string | null) => {
                rmSync(packagePath, { force: true });
                if (contents !== null) {
                    writeFileSync(packagePath, contents);
                }
            };
            const commit = (message: string) => {
                git(['add', '-A']);
                git(['commit', '--quiet', '--allow-empty', '-m', message]);
                return git(['rev-parse', 'HEAD']);
            };
            const planAt = (base: string, head: string) => {
                const result = runPlan(root, base, head, output);
                expect(result.status, result.stderr).toBe(0);
                const plan = readManifest(root);
                expect(readFileSync(output, 'utf8')).toContain(
                    `profile=${String(plan.profile)}\ncodeql=${String(plan.codeql)}\nlint=`
                );
                return plan;
            };
            const expectRefusal = (base: string, head: string) => {
                const result = runPlan(root, base, head, output);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('not a two-parent merge of the candidate head');
            };
            const expectBroad = (base: string, head: string) => {
                expect(planAt(base, head)).toMatchObject({ profile: 'broad', codeql: true });
            };

            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            writeFileSync(join(root, '.gitignore'), 'output\npr-validation-scope.json\n');
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            writeFileSync(join(root, 'tests/e2e/undo.spec.ts'), 'export const undo = 0;\n');
            writePackage(packageText(baseline));
            const base = commit('base');

            mkdirSync(join(root, 'scripts'), { recursive: true });
            writeFileSync(join(root, 'scripts/retargetCapabilitySnapshot.ts'), 'export const fixture = true;\n');
            mkdirSync(join(root, 'docs'), { recursive: true });
            writeFileSync(join(root, 'docs/change.md'), '# Tooling\n');
            writePackage(packageText(known));
            const head = commit('known operational route and tooling');
            expect(planAt(base, head)).toMatchObject({
                profile: 'tooling',
                codeql: true,
                reasons: expect.arrayContaining([
                    {
                        path: 'package.json',
                        reason: 'known operational script route; security/static checks without end-to-end execution',
                    },
                ]),
            });
            expect(readFileSync(output, 'utf8')).toMatch(/^profile=tooling\ncodeql=true\nlint=/u);
            writePackage(
                packageText({ ...known, surprise: 'node scripts/other.ts' }, { dependencies: { new: '1.0.0' } })
            );
            expect(planAt(base, head).profile).toBe('tooling');
            writePackage(packageText(baseline));
            const removalHead = commit('remove known route');
            expect(planAt(head, removalHead)).toMatchObject({ profile: 'tooling', codeql: true });
            expectRefusal(base, head);

            writePackage(packageText({ ...baseline, 'retarget:plan': 'node scripts/unknown.ts' }));
            const unsafeCandidate = commit('unsafe candidate package command');
            writePackage(packageText(known));
            const safeCheckout = commit('safe checkout after candidate');
            expect(git(['rev-parse', 'HEAD'])).toBe(safeCheckout);
            expectRefusal(removalHead, unsafeCandidate);

            const cases: { name: string; before: string; after: string | null; extra?: string }[] = [
                {
                    name: 'unknown old route',
                    before: packageText({ ...baseline, 'retarget:plan': 'node scripts/unknown.ts' }),
                    after: packageText(known),
                },
                {
                    name: 'unknown new route',
                    before: packageText(known),
                    after: packageText({ ...baseline, 'retarget:plan': 'node scripts/unknown.ts' }),
                },
                {
                    name: 'unknown script key',
                    before: packageText(baseline),
                    after: packageText({ ...baseline, 'other:plan': 'node scripts/retargetCapabilitySnapshot.ts' }),
                },
                {
                    name: 'route flag',
                    before: packageText(baseline),
                    after: packageText({
                        ...baseline,
                        'retarget:plan': 'node scripts/retargetCapabilitySnapshot.ts --unsafe',
                    }),
                },
                {
                    name: 'dependency change',
                    before: packageText(baseline),
                    after: packageText(known, { dependencies: { new: '1.0.0' } }),
                },
                {
                    name: 'package manager change',
                    before: packageText(baseline),
                    after: packageText(known, { packageManager: 'pnpm@99' }),
                },
                {
                    name: 'unknown field change',
                    before: packageText(baseline),
                    after: packageText(known, { futurePolicy: true }),
                },
                {
                    name: 'product mix',
                    before: packageText(baseline),
                    after: packageText(known),
                    extra: 'src/app/bootstrap.ts',
                },
                {
                    name: 'shared mix',
                    before: packageText(baseline),
                    after: packageText(known),
                    extra: 'scripts/e2eServerIdentity.ts',
                },
                {
                    name: 'config mix',
                    before: packageText(baseline),
                    after: packageText(known),
                    extra: 'vite.config.ts',
                },
                {
                    name: 'lockfile mix',
                    before: packageText(baseline),
                    after: packageText(known),
                    extra: 'pnpm-lock.yaml',
                },
                { name: 'malformed JSON', before: packageText(baseline), after: '{' },
                {
                    name: 'duplicate key',
                    before: packageText(baseline),
                    after: '{"name":"scope-fixture","scripts":{},"scripts":{"retarget:plan":"node scripts/retargetCapabilitySnapshot.ts"}}\n',
                },
                {
                    name: 'missing scripts',
                    before: packageText(baseline),
                    after: `${JSON.stringify({ name: 'scope-fixture' }, null, 4)}\n`,
                },
                {
                    name: 'non-string command',
                    before: packageText(baseline),
                    after: `${JSON.stringify({ name: 'scope-fixture', scripts: { 'retarget:plan': 1 } }, null, 4)}\n`,
                },
                { name: 'deleted package', before: packageText(baseline), after: null },
            ];
            for (const testCase of cases) {
                writePackage(testCase.before);
                const caseBase = commit(`${testCase.name} base`);
                writePackage(testCase.after);
                if (testCase.extra) {
                    const fullPath = join(root, testCase.extra);
                    mkdirSync(dirname(fullPath), { recursive: true });
                    writeFileSync(fullPath, '// mixed change\n');
                }
                const caseHead = commit(testCase.name);
                expectBroad(caseBase, caseHead);
            }

            writePackage(packageText(baseline));
            const deletionBase = commit('deletion base');
            writePackage(packageText(known));
            chmodSync(packagePath, 0o755);
            const executableHead = commit('executable package');
            expectBroad(deletionBase, executableHead);
            chmodSync(packagePath, 0o644);
            const renameBase = commit('restore package mode');
            renameSync(packagePath, join(root, 'renamed-package.json'));
            const renameHead = commit('rename package');
            expectBroad(renameBase, renameHead);
        },
        IMMUTABLE_PACKAGE_ROUTES_TIMEOUT_MS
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
