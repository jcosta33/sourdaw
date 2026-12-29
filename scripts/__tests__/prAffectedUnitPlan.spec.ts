import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    AffectedUnitPlanFailure,
    BASE_UNIT_SPEC_COST_MS,
    MAX_SELECTED_UNIT_SPECS,
    buildAffectedUnitPlan,
    classifyAffectedUnitChanges,
    estimateAffectedUnitCostMs,
    planAffectedUnits,
    renderAffectedUnitAnnotations,
    renderAffectedUnitStepSummary,
    sealAffectedUnitPlan,
    validateValidationScopeManifest,
    type AffectedUnitPlanContent,
    type AffectedUnitReason,
} from '../prAffectedUnitPlan';
import { manifestDigest } from '../prManifestDigest';

import type { AffectedUnitGraph } from '../prAffectedUnitGraph';
import type { ChangedRecord } from '../prValidationScopeCheckout';

const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const CHECKOUT = '2'.repeat(40);
const IDENTITY = { base: BASE, head: HEAD, checkout: CHECKOUT };
const ENGINES = { vitest: '5.1.0', vite: '8.3.8' };

function change(path: string, status = 'M'): ChangedRecord {
    return { path, status };
}

type FakeGraphOptions = {
    unitSpecs: readonly string[];
    selectedByPath?: Readonly<Record<string, readonly string[]>>;
    combined?: readonly string[];
    configDependencies?: readonly string[];
    failSelection?: boolean;
    failPath?: string;
};

function fakeGraph(options: FakeGraphOptions) {
    const calls = { combined: [] as string[][], perPath: [] as string[] };
    const graph: AffectedUnitGraph = {
        totalUnitSpecs: options.unitSpecs.length,
        unitSpecs: options.unitSpecs,
        engineVersions: ENGINES,
        configDependencies: options.configDependencies ?? [],
        selectForPaths: async (paths) => {
            calls.combined.push([...paths]);
            if (options.failSelection === true) {
                throw new Error('graph selection failed');
            }
            const combined = options.combined ?? [];
            return [...combined];
        },
        selectForPath: async (path) => {
            calls.perPath.push(path);
            if (options.failPath === path) {
                throw new Error('graph path failed');
            }
            const selected = options.selectedByPath?.[path];
            return selected === undefined ? [] : [...selected];
        },
        close: async () => {},
    };
    return { graph, calls };
}

async function planFor(
    changes: readonly ChangedRecord[],
    options: Partial<FakeGraphOptions> & { diffSummary?: readonly string[] } = {}
): Promise<{ content: AffectedUnitPlanContent; calls: { combined: string[][]; perPath: string[] } }> {
    const { graph, calls } = fakeGraph({
        unitSpecs: options.unitSpecs ?? [],
        selectedByPath: options.selectedByPath,
        combined: options.combined,
        configDependencies: options.configDependencies,
        failSelection: options.failSelection,
        failPath: options.failPath,
    });
    const content = await buildAffectedUnitPlan(
        { ...IDENTITY, changes, diffSummary: options.diffSummary ?? [] },
        graph
    );
    return { content, calls };
}

const SOURCE = 'src/modules/Sample/models/alpha.ts';
const SPEC_A = 'src/modules/Sample/__tests__/alpha.spec.ts';
const SPEC_B = 'src/modules/Sample/__tests__/beta.spec.ts';
const SPEC_OTHER = 'src/modules/Sample/__tests__/gamma.spec.ts';
const EXCLUDED_SPEC = 'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts';

const folders: string[] = [];

function temporaryRoot(): string {
    const folder = mkdtempSync(join(tmpdir(), 'pr-affected-unit-plan-'));
    folders.push(folder);
    return folder;
}

afterEach(() => {
    for (const folder of folders.splice(0)) {
        rmSync(folder, { recursive: true, force: true });
    }
});

function failureReason(run: () => unknown): AffectedUnitReason {
    try {
        run();
    } catch (error) {
        if (error instanceof AffectedUnitPlanFailure) {
            return error.reason;
        }
        throw error;
    }
    throw new Error('expected the manifest to be refused');
}

function validScopeContent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        version: 2,
        profile: 'broad',
        reasons: [{ path: 'src/a.ts', reason: 'product input' }],
        base: BASE,
        head: HEAD,
        checkout: CHECKOUT,
        changes: [{ path: 'src/a.ts', status: 'M' }],
        diffSummary: [],
        lint: { mode: 'full' },
        ...overrides,
    };
}

function validScopeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const content = validScopeContent(overrides);
    return { ...content, digest: manifestDigest(content) };
}

function writeScopeManifest(root: string, manifest: Record<string, unknown>): void {
    writeFileSync(join(root, 'pr-validation-scope.json'), JSON.stringify(manifest));
}

function git(root: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GIT_TRACE2_EVENT: '0' },
    }).trim();
}

function temporaryGitRoot(): { root: string; head: string } {
    const root = temporaryRoot();
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'ci@example.invalid');
    git(root, 'config', 'user.name', 'Affected unit test');
    writeFileSync(join(root, 'README.md'), '# fixture\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'base');
    return { root, head: git(root, 'rev-parse', 'HEAD') };
}

function parseJsonObject(source: string, label: string): Record<string, unknown> {
    const value: unknown = JSON.parse(source);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be a JSON object`);
    }
    return Object.fromEntries(Object.entries(value));
}

describe('affected unit plan classification', () => {
    it('keeps documentation-only changes out of the v1 unit inputs', async () => {
        const { content, calls } = await planFor([
            change('docs/06-testing.md'),
            change('README.md'),
            change('.agents/skills/example.md'),
        ]);
        expect(content.outcome).toBe('not-applicable');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(content.reasons).toHaveLength(3);
        expect(content.reasons.every((reason) => reason.code === 'outside-v1-scope')).toBe(true);
        expect(content.scopeExclusions).toContainEqual(
            expect.objectContaining({ path: EXCLUDED_SPEC, reason: expect.stringContaining('static') })
        );
        expect(calls.combined).toEqual([]);
        expect(calls.perPath).toEqual([]);
    });

    it.each([
        'scripts/affectedUnitFixtureTool.ts',
        'electron/affectedUnitFixture.ts',
        'public/wasm/daw-dsp/daw_dsp.js',
    ])('passes non-src input %s through the resolved graph', async (path) => {
        const { content, calls } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.selectedCount).toBe(1);
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path });
        expect(calls.combined).toEqual([[path]]);
        expect(calls.perPath).toEqual([path]);
    });

    it('routes an uncovered non-src input to full, never outside-v1-scope or not-applicable', async () => {
        const input = 'public/unreferenced-asset.js';
        const { content, calls } = await planFor([change(input)], { unitSpecs: [SPEC_A], combined: [] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: input });
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.combined).toEqual([[input]]);
        expect(calls.perPath).toEqual([input]);
    });

    it('routes a change to the existing-runner excluded spec to full without selecting it', async () => {
        const { content } = await planFor([change(EXCLUDED_SPEC)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
    });

    it('selects sorted covering specs for an M-status src source change', async () => {
        const { content, calls } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_B, SPEC_A, SPEC_OTHER],
            selectedByPath: { [SOURCE]: [SPEC_B, SPEC_A] },
            combined: [SPEC_B, SPEC_A],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A, SPEC_B]);
        expect(content.selectedCount).toBe(2);
        expect(content.totalUnitSpecs).toBe(3);
        expect(content.skippedCount).toBe(1);
        expect(content.base).toBe(BASE);
        expect(content.head).toBe(HEAD);
        expect(content.checkout).toBe(CHECKOUT);
        expect(content.engines).toEqual(ENGINES);
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: SOURCE });
        expect(calls.combined).toEqual([[SOURCE]]);
        expect(calls.perPath).toEqual([SOURCE]);
    });

    it('selects a directly changed spec explicitly even when the graph query returns nothing', async () => {
        const spec = 'src/modules/Sample/__tests__/changed.spec.ts';
        const { content, calls } = await planFor([change(spec)], {
            unitSpecs: [spec, SPEC_OTHER],
            combined: [],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([spec]);
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: spec });
        expect(calls.perPath).toEqual([]);
    });

    it.each(['A', 'D', 'T', 'U', 'R100', 'C100'])('routes non-M status %s to full fallback', async (status) => {
        const { content, calls } = await planFor([change('src/added.ts', status)], {
            unitSpecs: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual(
            expect.objectContaining({ code: 'change-status-not-modified', path: 'src/added.ts', detail: status })
        );
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.combined).toEqual([]);
    });

    it('keeps both sides of a rename in the classification', () => {
        const classification = classifyAffectedUnitChanges(
            [change('src/old.ts', 'R100'), change('src/new.ts', 'R100')],
            []
        );
        expect(classification.fullReasons).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ code: 'change-status-not-modified', path: 'src/old.ts' }),
                expect.objectContaining({ code: 'change-status-not-modified', path: 'src/new.ts' }),
            ])
        );
        expect(classification.changedSources).toEqual([]);
    });

    it('routes any non-empty diff summary, including a mode change, to full fallback', async () => {
        const summary = 'mode change 100644 => 100755 src/modules/Sample/models/alpha.ts';
        const { content, calls } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
        expect(calls.combined).toEqual([]);
    });

    it.each([
        ['vite.config.ts', 'global-config-input'],
        ['tsconfig.app.json', 'global-config-input'],
        ['package.json', 'global-config-input'],
        ['pnpm-lock.yaml', 'global-config-input'],
        ['pnpm-workspace.yaml', 'global-config-input'],
        ['.node-version', 'global-config-input'],
        ['patches/example.patch', 'global-config-input'],
        ['src/setupTests.ts', 'test-runner-input'],
        ['scripts/runVitestZeroTestGuard.ts', 'test-runner-input'],
        ['scripts/prAffectedUnitPlan.ts', 'selector-self-change'],
        ['scripts/prAffectedUnitContract.ts', 'selector-self-change'],
        ['scripts/prAffectedUnitRules.ts', 'selector-self-change'],
        ['scripts/prAffectedUnitManifest.ts', 'selector-self-change'],
        ['scripts/prValidationScopeCheckout.ts', 'selector-self-change'],
        ['.github/workflows/validation.yml', 'workflow-self-change'],
    ])('routes global/test-runner input %s to full fallback', async (path, code) => {
        const { content, calls } = await planFor([change(path)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual(expect.objectContaining({ code, path }));
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.combined).toEqual([]);
    });

    it('routes a transitive Vite config dependency to full without graph selection', async () => {
        const leaf = 'scripts/configLeaf.ts';
        const { content, calls } = await planFor([change(leaf)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [leaf]: [SPEC_A] },
            combined: [SPEC_A],
            configDependencies: ['vite.config.ts', 'scripts/configHelper.ts', leaf],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({
            code: 'global-config-input',
            path: leaf,
            detail: 'resolved Vite config dependency',
        });
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.combined).toEqual([]);
        expect(calls.perPath).toEqual([]);
    });

    it('routes a changed src source with no covering spec to full, never zero success', async () => {
        const { content } = await planFor([change('src/modules/Sample/models/unreferenced.ts')], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({
            code: 'no-covering-spec',
            path: 'src/modules/Sample/models/unreferenced.ts',
        });
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
    });

    it('routes a selected set over the spec-count budget to full fallback', async () => {
        const specs = Array.from(
            { length: MAX_SELECTED_UNIT_SPECS + 1 },
            (_, index) => `src/budget/__tests__/spec${String(index).padStart(3, '0')}.spec.ts`
        );
        const budgetSource = 'src/budget/source.ts';
        const { content } = await planFor([change(budgetSource)], {
            unitSpecs: specs,
            selectedByPath: { [budgetSource]: specs },
            combined: specs,
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons.map((reason) => reason.code)).toEqual(
            expect.arrayContaining(['budget-spec-count', 'budget-estimated-cost'])
        );
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
    });

    it('routes an over-ten-minute estimated set to full fallback', async () => {
        const expensive = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
        expect(estimateAffectedUnitCostMs([expensive])).toBe(850_000);
        expect(estimateAffectedUnitCostMs(['src/not-in-duration-map.spec.ts'])).toBe(BASE_UNIT_SPEC_COST_MS);
        const expensiveSource = 'src/modules/AiRuntime/models/expensive.ts';
        const { content } = await planFor([change(expensiveSource)], {
            unitSpecs: [expensive],
            selectedByPath: { [expensiveSource]: [expensive] },
            combined: [expensive],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual(expect.objectContaining({ code: 'budget-estimated-cost' }));
        expect(content.selectedSpecs).toEqual([]);
    });

    it('turns a graph selection failure into an error outcome', async () => {
        const { content } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            failSelection: true,
        });
        expect(content.outcome).toBe('error');
        expect(content.reasons).toContainEqual(
            expect.objectContaining({ code: 'graph-selection-failed', detail: 'graph selection failed' })
        );
        expect(content.selectedSpecs).toEqual([]);
    });

    it('turns a per-path graph failure into an error outcome', async () => {
        const { content } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
            failPath: SOURCE,
        });
        expect(content.outcome).toBe('error');
        expect(content.reasons).toContainEqual(
            expect.objectContaining({ code: 'graph-selection-failed', path: SOURCE })
        );
        expect(content.selectedSpecs).toEqual([]);
    });

    it('produces a deterministic plan content and digest for the same inputs', async () => {
        const options = {
            unitSpecs: [SPEC_B, SPEC_A, SPEC_OTHER],
            selectedByPath: { [SOURCE]: [SPEC_B, SPEC_A] },
            combined: [SPEC_A, SPEC_B],
        };
        const first = await planFor([change(SOURCE)], options);
        const second = await planFor([change(SOURCE)], options);
        expect(sealAffectedUnitPlan(second.content)).toEqual(sealAffectedUnitPlan(first.content));
        const sealed = sealAffectedUnitPlan(first.content);
        expect(sealed.digest).toMatch(/^[a-f0-9]{64}$/u);
        expect(manifestDigest(first.content)).toBe(sealed.digest);
        const tampered = { ...first.content, selectedSpecs: [SPEC_A] };
        expect(manifestDigest(tampered)).not.toBe(sealed.digest);
    });

    it('renders full and error summaries and annotations with fail-closed copy', async () => {
        const { content: fullContent } = await planFor([change('src/modules/Sample/models/unreferenced.ts')], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        const full = sealAffectedUnitPlan(fullContent);
        expect(full.outcome).toBe('full');
        expect(renderAffectedUnitStepSummary(full)).toContain(
            'A full-suite safety fallback is required. The execution step fails closed: it runs no unit tests and launches no full suite.'
        );
        const fullAnnotations = renderAffectedUnitAnnotations(full);
        expect(fullAnnotations).toHaveLength(1);
        expect(fullAnnotations[0]).toContain('::warning title=Affected unit tests (non-gating)::');
        expect(fullAnnotations[0]).toContain(
            'The execution step fails closed: no unit tests will run and no full suite will be launched.'
        );

        const { content: errorContent } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            failSelection: true,
        });
        const error = sealAffectedUnitPlan(errorContent);
        expect(error.outcome).toBe('error');
        expect(renderAffectedUnitStepSummary(error)).toContain(
            'The plan reported an error. The execution step fails closed: it runs no unit tests, launches no full suite, and the condition is not converted into a fallback or a pass.'
        );
        const errorAnnotations = renderAffectedUnitAnnotations(error);
        expect(errorAnnotations).toHaveLength(1);
        expect(errorAnnotations[0]).toContain('::error title=Affected unit tests (non-gating)::');
        expect(errorAnnotations[0]).toContain(
            'Fail closed: the execution step runs no unit tests and launches no full suite.'
        );
    });
});

describe('validation scope manifest validation and error outcomes', () => {
    it('validates the v2 manifest and refuses version, digest, path and status problems', () => {
        const valid = validScopeManifest();
        expect(validateValidationScopeManifest(valid)).toMatchObject({
            base: BASE,
            head: HEAD,
            checkout: CHECKOUT,
            changes: [{ path: 'src/a.ts', status: 'M' }],
            diffSummary: [],
        });

        expect(failureReason(() => validateValidationScopeManifest({ ...valid, version: 1 })).code).toBe(
            'scope-manifest-version'
        );
        const staleDigest = { ...valid, changes: [{ path: 'src/b.ts', status: 'M' }] };
        expect(failureReason(() => validateValidationScopeManifest(staleDigest)).code).toBe(
            'scope-manifest-digest-mismatch'
        );
        const unsafe = validScopeManifest({ changes: [{ path: '../outside.ts', status: 'M' }] });
        expect(failureReason(() => validateValidationScopeManifest(unsafe))).toMatchObject({
            code: 'scope-manifest-unsafe-path',
            detail: '../outside.ts',
        });
        const badStatus = validScopeManifest({ changes: [{ path: 'src/a.ts', status: 'X' }] });
        expect(failureReason(() => validateValidationScopeManifest(badStatus))).toMatchObject({
            code: 'scope-manifest-invalid-status',
            detail: 'X',
        });
        const emptyChanges = validScopeManifest({ changes: [] });
        expect(failureReason(() => validateValidationScopeManifest(emptyChanges)).code).toBe('scope-manifest-invalid');
        const badSummary = validScopeManifest({ diffSummary: [3] });
        expect(failureReason(() => validateValidationScopeManifest(badSummary)).code).toBe('scope-manifest-invalid');
    });

    it('refuses BASE_SHA, HEAD_SHA and missing environment bindings as error outcomes', async () => {
        const root = temporaryRoot();
        writeScopeManifest(root, validScopeManifest());

        const baseMismatch = await planAffectedUnits(root, {
            BASE_SHA: '3'.repeat(40),
            HEAD_SHA: HEAD,
            GITHUB_SHA: CHECKOUT,
        });
        expect(baseMismatch.exitCode).toBe(1);
        expect(baseMismatch.manifest.outcome).toBe('error');
        expect(baseMismatch.manifest.reasons).toContainEqual(expect.objectContaining({ code: 'scope-base-mismatch' }));
        expect(baseMismatch.manifest.selectedSpecs).toEqual([]);
        expect(baseMismatch.manifest.selectedCount).toBe(0);

        const headMismatch = await planAffectedUnits(root, {
            BASE_SHA: BASE,
            HEAD_SHA: '4'.repeat(40),
            GITHUB_SHA: CHECKOUT,
        });
        expect(headMismatch.exitCode).toBe(1);
        expect(headMismatch.manifest.reasons).toContainEqual(expect.objectContaining({ code: 'scope-head-mismatch' }));

        const missingEnv = await planAffectedUnits(root, { BASE_SHA: BASE, HEAD_SHA: HEAD });
        expect(missingEnv.exitCode).toBe(1);
        expect(missingEnv.manifest.outcome).toBe('error');
        expect(missingEnv.manifest.reasons).toContainEqual(
            expect.objectContaining({
                code: 'scope-environment-missing',
                detail: 'GITHUB_SHA must be a 40-character SHA',
            })
        );
    });

    it('refuses a checkout that differs from git HEAD or GITHUB_SHA', async () => {
        const { root, head: gitHead } = temporaryGitRoot();

        const wrongCheckout = 'c'.repeat(40);
        writeScopeManifest(root, validScopeManifest({ checkout: wrongCheckout }));
        const gitMismatch = await planAffectedUnits(root, {
            BASE_SHA: BASE,
            HEAD_SHA: HEAD,
            GITHUB_SHA: wrongCheckout,
        });
        expect(gitMismatch.exitCode).toBe(1);
        expect(gitMismatch.manifest.outcome).toBe('error');
        expect(gitMismatch.manifest.reasons).toContainEqual(
            expect.objectContaining({ code: 'scope-checkout-mismatch' })
        );

        writeScopeManifest(root, validScopeManifest({ checkout: gitHead }));
        const envMismatch = await planAffectedUnits(root, {
            BASE_SHA: BASE,
            HEAD_SHA: HEAD,
            GITHUB_SHA: 'd'.repeat(40),
        });
        expect(envMismatch.exitCode).toBe(1);
        expect(envMismatch.manifest.reasons).toContainEqual(
            expect.objectContaining({ code: 'scope-checkout-mismatch' })
        );
    });

    it('writes an error plan manifest, outputs and summary and exits non-zero', () => {
        const root = temporaryRoot();
        const invalid = validScopeManifest();
        invalid.digest = '0'.repeat(64);
        writeScopeManifest(root, invalid);
        const output = join(root, 'github-output');
        const summary = join(root, 'github-summary');
        writeFileSync(output, '');
        writeFileSync(summary, '');

        const result = spawnSync(process.execPath, [resolve('scripts/prAffectedUnitPlan.ts'), 'plan'], {
            cwd: root,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_TRACE2_EVENT: '0',
                BASE_SHA: BASE,
                HEAD_SHA: HEAD,
                GITHUB_SHA: CHECKOUT,
                GITHUB_OUTPUT: output,
                GITHUB_STEP_SUMMARY: summary,
            },
        });
        expect(result.status, result.stderr).toBe(1);

        const plan = parseJsonObject(readFileSync(join(root, 'pr-affected-unit-scope.json'), 'utf8'), 'plan manifest');
        expect(plan.outcome).toBe('error');
        expect(plan.selectedSpecs).toEqual([]);
        expect(plan.selectedCount).toBe(0);
        expect(plan.reasons).toContainEqual(expect.objectContaining({ code: 'scope-manifest-digest-mismatch' }));
        expect(typeof plan.digest).toBe('string');
        expect(readFileSync(output, 'utf8')).toMatch(/^outcome=error\n/u);
        expect(readFileSync(output, 'utf8')).toContain('totalUnitSpecs=\n');
        expect(readFileSync(summary, 'utf8')).toContain('The plan reported an error. The execution step fails closed');
        expect(result.stdout).toContain('::error title=Affected unit tests (non-gating)::');
        expect(result.stdout).toContain(
            'Fail closed: the execution step runs no unit tests and launches no full suite.'
        );
    });

    it('writes a sealed not-applicable plan, outputs and summary and exits zero', () => {
        const { root } = temporaryGitRoot();
        const base = git(root, 'rev-parse', 'HEAD');
        writeFileSync(join(root, 'README.md'), '# fixture\n\nchanged\n');
        git(root, 'add', '.');
        git(root, 'commit', '-q', '-m', 'docs only');
        const head = git(root, 'rev-parse', 'HEAD');
        writeScopeManifest(
            root,
            validScopeManifest({
                profile: 'docs',
                reasons: [{ path: 'README.md', reason: 'documentation; no code validation' }],
                base,
                head,
                checkout: head,
                changes: [{ path: 'README.md', status: 'M' }],
                diffSummary: [],
            })
        );
        const output = join(root, 'github-output');
        const summary = join(root, 'github-summary');
        writeFileSync(output, '');
        writeFileSync(summary, '');

        const result = spawnSync(process.execPath, [resolve('scripts/prAffectedUnitPlan.ts'), 'plan'], {
            cwd: root,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_TRACE2_EVENT: '0',
                BASE_SHA: base,
                HEAD_SHA: head,
                GITHUB_SHA: head,
                GITHUB_OUTPUT: output,
                GITHUB_STEP_SUMMARY: summary,
            },
        });
        expect(result.status, result.stderr).toBe(0);

        const plan = parseJsonObject(readFileSync(join(root, 'pr-affected-unit-scope.json'), 'utf8'), 'plan manifest');
        expect(plan.outcome).toBe('not-applicable');
        expect(plan.base).toBe(base);
        expect(plan.head).toBe(head);
        expect(plan.checkout).toBe(head);
        expect(plan.selectedSpecs).toEqual([]);
        expect(plan.selectedCount).toBe(0);
        expect(plan.totalUnitSpecs).toBe(0);
        expect(plan.skippedCount).toBe(0);
        expect(plan.reasons).toContainEqual(expect.objectContaining({ code: 'outside-v1-scope', path: 'README.md' }));
        const { digest, ...content } = plan;
        expect(manifestDigest(content)).toBe(digest);
        expect(readFileSync(output, 'utf8')).toBe(
            'outcome=not-applicable\nselectedCount=0\ntotalUnitSpecs=0\nskippedCount=0\n'
        );
        const summaryText = readFileSync(summary, 'utf8');
        expect(summaryText).toContain(
            'No v1 `src/**` unit input changed. The execution step runs no unit tests and exits 0'
        );
        expect(summaryText).toContain('not-applicable');
        expect(result.stdout).toContain(
            '::notice title=Affected unit tests (non-gating)::No v1 src unit input changed; not-applicable. No unit tests will run.'
        );
    });
});
