import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ISOLATED_ACCOUNT_UNIT_SPECS } from '../isolatedUnitSpecs';
import { isV1UnitSpecPath, type AffectedUnitGraph } from '../prAffectedUnitGraph';
import * as pathTriggers from '../prAffectedUnitPathTriggers.ts';
import {
    AFFECTED_UNIT_PATH_TRIGGERS,
    AffectedUnitPlanFailure,
    BASE_UNIT_SPEC_COST_MS,
    DEDICATED_AFFECTED_UNIT_SHARD_MS,
    MAX_AFFECTED_UNIT_SHARDS,
    SINGLE_SHARD_MAX_SPECS,
    TARGET_AFFECTED_UNIT_SHARD_MS,
    buildAffectedUnitPlan,
    classifyAffectedUnitChanges,
    estimateAffectedUnitCostMs,
    estimateAffectedUnitSpecCostMs,
    isolatedShardIndices,
    makePlanContent,
    matchAffectedUnitPathTriggers,
    partitionAffectedUnitShards,
    planAffectedUnits,
    renderAffectedUnitAnnotations,
    renderAffectedUnitOutputs,
    renderAffectedUnitStepSummary,
    sealAffectedUnitPlan,
    shardNeedsIsolatedAccount,
    validateValidationScopeManifest,
    type AffectedUnitPlanContent,
    type AffectedUnitReason,
} from '../prAffectedUnitPlan';
import { manifestDigest } from '../prManifestDigest';
import { prUnitTestDurationsMs } from '../prUnitTestDurations';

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
    dependencyIndex?: readonly string[];
    configDependencies?: readonly string[];
    failSelection?: boolean;
};

function fakeGraph(options: FakeGraphOptions) {
    const calls = { affected: [] as string[][] };
    const graph: AffectedUnitGraph = {
        totalUnitSpecs: options.unitSpecs.length,
        unitSpecs: options.unitSpecs,
        engineVersions: ENGINES,
        configDependencies: options.configDependencies ?? [],
        selectAffected: async (paths) => {
            calls.affected.push([...paths]);
            if (options.failSelection === true) {
                throw new Error('graph selection failed');
            }
            const selectedSpecs = [...new Set(options.combined ?? [])].sort();
            const dependencyIndexSource = options.dependencyIndex ?? Object.keys(options.selectedByPath ?? {});
            const dependencyIndex = [...dependencyIndexSource].sort();
            return { selectedSpecs, dependencyIndex };
        },
        close: async () => {},
    };
    return { graph, calls };
}

async function planFor(
    changes: readonly ChangedRecord[],
    options: Partial<FakeGraphOptions> & { diffSummary?: readonly string[] } = {}
): Promise<{ content: AffectedUnitPlanContent; calls: { affected: string[][] } }> {
    const { graph, calls } = fakeGraph({
        unitSpecs: options.unitSpecs ?? [],
        selectedByPath: options.selectedByPath,
        combined: options.combined,
        dependencyIndex: options.dependencyIndex,
        configDependencies: options.configDependencies,
        failSelection: options.failSelection,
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
        expect(calls.affected).toEqual([]);
    });

    it('keeps added documentation out of the v1 unit inputs', async () => {
        const { content, calls } = await planFor([
            change('docs/06-testing.md', 'A'),
            change('README.md', 'A'),
            change('.agents/skills/example.md', 'A'),
        ]);
        expect(content.outcome).toBe('not-applicable');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(content.reasons).toEqual([
            { code: 'outside-v1-scope', path: '.agents/skills/example.md' },
            { code: 'outside-v1-scope', path: 'README.md' },
            { code: 'outside-v1-scope', path: 'docs/06-testing.md' },
        ]);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        '.oxlintrc.json',
        '.oxlint-plugins.json',
        'oxlint-quality-baseline.json',
        'scripts/lintSizeCeilings.json',
        'electron/__tests__/webviewSecurity.spec.ts',
    ])('keeps proven v1-independent input %s outside the unit graph', async (path) => {
        const classification = classifyAffectedUnitChanges([change(path)], []);
        expect(classification.fullReasons).toEqual([]);
        expect(classification.changedSpecs).toEqual([]);
        expect(classification.changedSources).toEqual([]);
        expect(classification.outsideV1Reasons).toEqual([{ code: 'outside-v1-scope', path }]);

        const { content, calls } = await planFor([change(path)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([{ code: 'outside-v1-scope', path }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it.each(['.oxlintrc.json', 'electron/__tests__/webviewSecurity.spec.ts'])(
        'keeps added proven v1-independent input %s outside the unit graph',
        async (path) => {
            const { content, calls } = await planFor([change(path, 'A')], {
                unitSpecs: [SPEC_A],
                diffSummary: [`create mode 100644 ${path}`],
            });
            expect(content.outcome).toBe('not-applicable');
            expect(content.reasons).toEqual([{ code: 'outside-v1-scope', path }]);
            expect(calls.affected).toEqual([]);
        }
    );

    it.each([
        ['public/legal/RELINKING.md', 'R100'],
        ['scripts/releaseProof.ts', 'T'],
        ['electron/__tests__/webviewSecurity.spec.ts', 'U'],
    ])('still routes %s with unsupported or unexplained status %s to full fallback', async (path, status) => {
        const { content, calls } = await planFor([change(path, status)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual(
            expect.objectContaining({ code: 'change-status-not-modified', path, detail: status })
        );
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it('routes deleted and verified renamed proven v1-independent inputs to not-applicable', async () => {
        const deleted = '.oxlintrc.json';
        const oldSpec = 'electron/__tests__/oldSecurity.spec.ts';
        const newSpec = 'electron/__tests__/newSecurity.spec.ts';
        const { content, calls } = await planFor(
            [change(deleted, 'D'), change(oldSpec, 'R100'), change(newSpec, 'R100')],
            {
                unitSpecs: [SPEC_A],
                diffSummary: [`delete mode 100644 ${deleted}`, `rename ${oldSpec} => ${newSpec} (100%)`],
            }
        );
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([
            { code: 'outside-v1-scope', path: deleted },
            { code: 'outside-v1-scope', path: newSpec },
            { code: 'outside-v1-scope', path: oldSpec },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        '.oxlintrc.json',
        'public/legal/RELINKING.md',
        'scripts/releaseProof.ts',
        'electron/__tests__/webviewSecurity.spec.ts',
    ])('still routes %s to full when the Vite config resolves it', async (path) => {
        const { content, calls } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            configDependencies: [path],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            { code: 'global-config-input', path, detail: 'resolved Vite config dependency' },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it('still routes an unrepresented summary line on a v1-independent input to full', async () => {
        const path = 'scripts/releaseProof.ts';
        const summary = `mode change 100644 => 100755 ${path}`;
        const { content } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
        expect(content.selectedSpecs).toEqual([]);
    });

    it.each([
        'scripts/affectedUnitFixtureTool.ts',
        'scripts/releaseProofTypes.txt',
        'electron/security.ts',
        'electron/__tests__/webviewSecurityHelper.ts',
        'public/legal/RELINKING.txt',
        'oxlint-quality-baseline.json.backup',
    ])('keeps near-miss non-v1 source %s in the resolved graph', async (path) => {
        const { content } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path });
    });

    it('routes an uncovered electron source to not-applicable with no-covering-spec', async () => {
        const path = 'electron/security.ts';
        const { content, calls } = await planFor([change(path)], { unitSpecs: [SPEC_A], combined: [] });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([{ code: 'no-covering-spec', path }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBe(0);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([[path]]);
    });

    it.each([
        ['package.json', 'global-config-input'],
        ['pnpm-lock.yaml', 'global-config-input'],
        ['.github/workflows/validation.yml', 'workflow-self-change'],
        ['scripts/prAffectedUnitRules.ts', 'selector-self-change'],
        ['src/setupTests.ts', 'test-runner-input'],
        ['scripts/basicPitchAssets.ts', 'test-runner-input'],
    ])('still routes protected input %s to full fallback', async (path, code) => {
        const { content, calls } = await planFor([change(path)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual(expect.objectContaining({ code, path }));
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it('plans a lint-tooling and arrangement change set as affected, not full', async () => {
        const added = 'src/modules/Arrangement/presentations/helpers/commitTimelineClipDrag.ts';
        const changedSpec = 'src/modules/Arrangement/stores/__tests__/trackStore.spec.ts';
        const { content, calls } = await planFor(
            [
                change('.oxlintrc.json'),
                change('.oxlint-plugins.json'),
                change('oxlint-quality-baseline.json'),
                change('scripts/lintSizeCeilings.json'),
                change(added, 'A'),
                change(changedSpec),
            ],
            {
                unitSpecs: [changedSpec, SPEC_A],
                selectedByPath: { [added]: [SPEC_A] },
                combined: [SPEC_A],
                diffSummary: [`create mode 100644 ${added}`],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([changedSpec, SPEC_A]);
        expect(content.reasons.filter((reason) => reason.code === 'outside-v1-scope')).toHaveLength(4);
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: added });
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: changedSpec });
        expect(content.reasons).not.toContainEqual(expect.objectContaining({ code: 'no-covering-spec' }));
        expect(calls.affected).toEqual([[added, changedSpec].sort()]);
    });

    it('plans relinking and release-proof changes as partial with release inventory selected', async () => {
        const releaseInventorySpec = 'scripts/__tests__/checkReleaseInventory.spec.ts';
        const releaseProofSpec = 'scripts/__tests__/releaseProof.spec.ts';
        const { content, calls } = await planFor(
            [
                change('docs/release.md'),
                change('public/legal/RELINKING.md'),
                change(releaseProofSpec),
                change('scripts/releaseProof.ts'),
                change('scripts/releaseProofGitTree.ts', 'A'),
                change('scripts/releaseProofLgplSource.ts', 'A'),
                change('scripts/releaseProofSource.ts'),
            ],
            {
                unitSpecs: [SPEC_A, releaseInventorySpec],
                selectedByPath: {
                    'scripts/releaseProof.ts': [SPEC_A],
                    'scripts/releaseProofGitTree.ts': [SPEC_A],
                    'scripts/releaseProofLgplSource.ts': [SPEC_A],
                    'scripts/releaseProofSource.ts': [SPEC_A],
                },
                combined: [SPEC_A],
                diffSummary: [
                    'create mode 100644 scripts/releaseProofGitTree.ts',
                    'create mode 100644 scripts/releaseProofLgplSource.ts',
                ],
            }
        );
        expect(content.outcome).toBe('partial');
        expect(content.selectedSpecs).toEqual([releaseInventorySpec, SPEC_A].sort());
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: releaseProofSpec });
        expect(content.reasons).toContainEqual({
            code: 'path-trigger',
            path: 'public/legal/RELINKING.md',
            detail: releaseInventorySpec,
        });
        expect(content.reasons).not.toContainEqual({ code: 'no-covering-spec', path: 'public/legal/RELINKING.md' });
        expect(calls.affected[0]).not.toContain(releaseProofSpec);
    });

    it('plans a legal-links change set as affected without the Electron spec input', async () => {
        const electronSpec = 'electron/__tests__/webviewSecurity.spec.ts';
        const electronSource = 'electron/security.ts';
        const changedView = 'src/modules/WorkspaceShell/presentations/views/Prompt/LlmStatusBadge.tsx';
        const addedView = 'src/modules/WorkspaceShell/presentations/views/Prompt/ModelLegalLinks.tsx';
        const changedSpec = 'src/modules/WorkspaceShell/presentations/views/Prompt/__tests__/LlmStatusBadge.spec.tsx';
        const { content, calls } = await planFor(
            [
                change(electronSpec),
                change(electronSource),
                change(changedView),
                change(addedView, 'A'),
                change(changedSpec),
            ],
            {
                unitSpecs: [changedSpec, SPEC_A],
                selectedByPath: {
                    [electronSource]: [SPEC_A],
                    [changedView]: [SPEC_A],
                    [addedView]: [SPEC_A],
                },
                combined: [SPEC_A],
                diffSummary: [`create mode 100644 ${addedView}`],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A, changedSpec]);
        expect(content.reasons).toContainEqual({ code: 'outside-v1-scope', path: electronSpec });
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: changedSpec });
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: electronSource });
        expect(content.reasons).not.toContainEqual(expect.objectContaining({ code: 'no-covering-spec' }));
        expect(calls.affected).toEqual([[electronSource, changedView, addedView, changedSpec].sort()]);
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
        expect(calls.affected).toEqual([[path]]);
    });

    it('routes an uncovered non-src input to not-applicable with no-covering-spec, never outside-v1-scope', async () => {
        const input = 'public/unreferenced-asset.js';
        const { content, calls } = await planFor([change(input)], { unitSpecs: [SPEC_A], combined: [] });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: input });
        expect(content.reasons).not.toContainEqual(expect.objectContaining({ code: 'outside-v1-scope' }));
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBe(0);
        expect(calls.affected).toEqual([[input]]);
    });

    it('routes a change to the existing-runner excluded spec to full without selecting it', async () => {
        const { content } = await planFor([change(EXCLUDED_SPEC)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
    });

    it('classifies an excluded spec separately from fullReasons alongside runnable v1 specs', () => {
        const classification = classifyAffectedUnitChanges([change(EXCLUDED_SPEC), change(SPEC_A)], []);
        expect(classification.fullReasons).toEqual([]);
        expect(classification.excludedSpecReasons).toEqual([{ code: 'existing-runner-excluded', path: EXCLUDED_SPEC }]);
        expect(classification.changedSpecs).toEqual([SPEC_A]);
        expect(classification.changedSources).toEqual([]);
    });

    it('keeps modified and added v1 specs in a partial plan for a #11264-shaped mixed change set', async () => {
        const proofDescriptor = 'src/modules/Arrangement/models/PluginDescriptors/ProofDescriptor.ts';
        const modifiedProofSpec = 'src/modules/Proof/models/__tests__/proofModel.spec.ts';
        const addedProofSpec = 'src/modules/Proof/useCases/__tests__/applyProof.spec.ts';
        const proofDocs = 'src/modules/Proof/AGENTS.md';
        const lintBaseline = 'oxlint-quality-baseline.json';
        const proofSpecs = [modifiedProofSpec, addedProofSpec].sort();
        const { content, calls } = await planFor(
            [
                change(EXCLUDED_SPEC),
                change(lintBaseline),
                change(proofDocs),
                change(proofDescriptor),
                change(modifiedProofSpec),
                change(addedProofSpec, 'A'),
            ],
            {
                unitSpecs: [...proofSpecs, SPEC_OTHER],
                selectedByPath: { [proofDescriptor]: [modifiedProofSpec] },
                combined: [modifiedProofSpec],
                diffSummary: [`create mode 100644 ${addedProofSpec}`],
            }
        );

        expect(content.outcome).toBe('partial');
        expect(content.selectedSpecs).toEqual(proofSpecs);
        expect(content.selectedSpecs).not.toContain(EXCLUDED_SPEC);
        expect(content.selectedCount).toBe(content.affectedCount);
        expect(content.selectedCount).toBe(2);
        expect(calls.affected).toEqual([[proofDescriptor, proofDocs, modifiedProofSpec, addedProofSpec].sort()]);
        expect(calls.affected[0]).not.toContain(EXCLUDED_SPEC);
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: modifiedProofSpec });
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: addedProofSpec });
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: proofDescriptor });
        expect(content.reasons).toContainEqual({ code: 'outside-v1-scope', path: lintBaseline });
        expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: proofDocs });

        const sealed = sealAffectedUnitPlan(content);
        const summary = renderAffectedUnitStepSummary(sealed);
        const annotations = renderAffectedUnitAnnotations(sealed);
        expect(summary).toContain('PARTIAL');
        expect(summary).toContain('existing-runner-excluded');
        expect(annotations[0]).toContain('PARTIAL');
        expect(annotations[0]).toContain('existing-runner-excluded');
    });

    it('keeps a covered v1 source in a partial plan and filters out an excluded spec from combined', async () => {
        const { content, calls } = await planFor([change(EXCLUDED_SPEC), change(SOURCE)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [EXCLUDED_SPEC, SPEC_A],
        });
        expect(content.outcome).toBe('partial');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.selectedSpecs).not.toContain(EXCLUDED_SPEC);
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: SOURCE });
        expect(calls.affected).toEqual([[SOURCE]]);
    });

    it('falls back to full when an excluded spec is paired only with an uncovered v1 source', async () => {
        const uncovered = 'src/modules/Sample/models/uncovered-with-excluded.ts';
        const { content, calls } = await planFor([change(EXCLUDED_SPEC), change(uncovered)], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        expect(content.outcome).toBe('full');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBeNull();
        expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
        expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: uncovered });
        expect(calls.affected).toEqual([[uncovered]]);
    });

    it('falls back to full when an excluded spec is paired only with an outside-v1 input', async () => {
        const { content, calls } = await planFor([change(EXCLUDED_SPEC), change('README.md')], {
            unitSpecs: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBeNull();
        expect(content.reasons).toEqual([{ code: 'existing-runner-excluded', path: EXCLUDED_SPEC }]);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        ['pnpm-lock.yaml', 'global-config-input'],
        ['src/setupTests.ts', 'test-runner-input'],
        ['scripts/prAffectedUnitRules.ts', 'selector-self-change'],
    ])(
        'falls back to full when an excluded spec is paired with full-forcing input %s and a v1 spec',
        async (path, code) => {
            const { content, calls } = await planFor([change(EXCLUDED_SPEC), change(path), change(SPEC_A)], {
                unitSpecs: [SPEC_A],
            });
            expect(content.outcome).toBe('full');
            expect(content.selectedSpecs).toEqual([]);
            expect(content.affectedCount).toBeNull();
            expect(content.reasons).toContainEqual({ code, path });
            expect(content.reasons).toContainEqual({ code: 'existing-runner-excluded', path: EXCLUDED_SPEC });
            expect(calls.affected).toEqual([]);
        }
    );

    it('falls back to full when an excluded spec has unsupported git status alongside a v1 spec', async () => {
        const { content, calls } = await planFor([change(EXCLUDED_SPEC, 'T'), change(SPEC_A)], {
            unitSpecs: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.reasons).toContainEqual({
            code: 'change-status-not-modified',
            path: EXCLUDED_SPEC,
            detail: 'T',
        });
        expect(calls.affected).toEqual([]);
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
        expect(content.affectedCount).toBe(2);
        expect(content.totalUnitSpecs).toBe(3);
        expect(content.skippedCount).toBe(1);
        expect(content.base).toBe(BASE);
        expect(content.head).toBe(HEAD);
        expect(content.checkout).toBe(CHECKOUT);
        expect(content.engines).toEqual(ENGINES);
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: SOURCE });
        expect(calls.affected).toEqual([[SOURCE]]);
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
        expect(content.affectedCount).toBe(1);
        expect(calls.affected).toEqual([[spec]]);
    });

    it('plans an added src source through the graph and selects its covering spec', async () => {
        const { content, calls } = await planFor([change(SOURCE, 'A')], {
            unitSpecs: [SPEC_A, SPEC_OTHER],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [`create mode 100644 ${SOURCE}`],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.selectedCount).toBe(1);
        expect(content.affectedCount).toBe(1);
        expect(content.reasons).toEqual([{ code: 'graph-affected', path: SOURCE }]);
        expect(calls.affected).toEqual([[SOURCE]]);
    });

    it('selects an added v1 unit spec directly', async () => {
        const spec = 'src/modules/Sample/__tests__/added.spec.ts';
        const { content, calls } = await planFor([change(spec, 'A')], {
            unitSpecs: [spec, SPEC_OTHER],
            diffSummary: [`create mode 100644 ${spec}`],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([spec]);
        expect(content.reasons).toEqual([{ code: 'changed-spec-selected', path: spec }]);
        expect(content.affectedCount).toBe(1);
        expect(calls.affected).toEqual([[spec]]);
    });

    it('plans an added non-src input through the resolved graph', async () => {
        const input = 'electron/affectedUnitFixture.ts';
        const { content, calls } = await planFor([change(input, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [input]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [`create mode 100644 ${input}`],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.reasons).toEqual([{ code: 'graph-affected', path: input }]);
        expect(calls.affected).toEqual([[input]]);
    });

    it('routes an added src source with no covering spec to not-applicable with no-covering-spec', async () => {
        const input = 'src/modules/Sample/models/added-unreferenced.ts';
        const { content, calls } = await planFor([change(input, 'A')], {
            unitSpecs: [SPEC_A],
            combined: [],
            diffSummary: [`create mode 100644 ${input}`],
        });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([{ code: 'no-covering-spec', path: input }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBe(0);
        expect(calls.affected).toEqual([[input]]);
    });

    it.each([
        ['vite.config.ts', 'global-config-input'],
        ['src/setupTests.ts', 'test-runner-input'],
        ['scripts/prAffectedUnitRules.ts', 'selector-self-change'],
        ['.github/workflows/validation.yml', 'workflow-self-change'],
        [EXCLUDED_SPEC, 'existing-runner-excluded'],
    ])('keeps the specific full fallback for an added protected input %s', async (path, code) => {
        const { content, calls } = await planFor([change(path, 'A')], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code, path }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('routes an added resolved Vite config dependency to full without graph selection', async () => {
        const leaf = 'scripts/configLeaf.ts';
        const { content, calls } = await planFor([change(leaf, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [leaf]: [SPEC_A] },
            combined: [SPEC_A],
            configDependencies: ['vite.config.ts', 'scripts/configHelper.ts', leaf],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            { code: 'global-config-input', path: leaf, detail: 'resolved Vite config dependency' },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(calls.affected).toEqual([]);
    });

    it.each(['T', 'U', 'R100', 'C100'])(
        'routes unsupported or unexplained status %s to full fallback',
        async (status) => {
            const { content, calls } = await planFor([change('src/removed.ts', status)], {
                unitSpecs: [SPEC_A],
            });
            expect(content.outcome).toBe('full');
            expect(content.reasons).toContainEqual(
                expect.objectContaining({
                    code: 'change-status-not-modified',
                    path: 'src/removed.ts',
                    detail: status,
                })
            );
            expect(content.selectedSpecs).toEqual([]);
            expect(content.selectedCount).toBe(0);
            expect(calls.affected).toEqual([]);
        }
    );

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

    it.each(['100644', '100755'])(
        'plans an added file through the graph when its create mode %s is represented',
        async (mode) => {
            const { content, calls } = await planFor([change(SOURCE, 'A')], {
                unitSpecs: [SPEC_A],
                selectedByPath: { [SOURCE]: [SPEC_A] },
                combined: [SPEC_A],
                diffSummary: [`create mode ${mode} ${SOURCE}`],
            });
            expect(content.outcome).toBe('affected');
            expect(content.selectedSpecs).toEqual([SPEC_A]);
            expect(content.reasons).toEqual([{ code: 'graph-affected', path: SOURCE }]);
            expect(calls.affected).toEqual([[SOURCE]]);
        }
    );

    it('routes a duplicate create-mode summary for one added path to full fallback', async () => {
        const summary = `create mode 100644 ${SOURCE}`;
        const { content, calls } = await planFor([change(SOURCE, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [summary, summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code: 'diff-summary-change', detail: summary }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('routes contradictory create modes for one added path to full fallback', async () => {
        const acceptedSummary = `create mode 100644 ${SOURCE}`;
        const duplicateSummary = `create mode 100755 ${SOURCE}`;
        const { content, calls } = await planFor([change(SOURCE, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [acceptedSummary, duplicateSummary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code: 'diff-summary-change', detail: duplicateSummary }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        ['v1 spec', 'src/modules/Sample/__tests__/added.spec.ts'],
        ['src source', SOURCE],
    ])('refuses an added %s without a create-mode summary', async (_label, path) => {
        const { content, calls } = await planFor([change(path, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            {
                code: 'added-file-mode-unproven',
                path,
                detail: 'missing create mode 100644 or 100755 summary',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('refuses an added non-src input without a create-mode summary', async () => {
        const input = 'electron/affectedUnitFixture.ts';
        const { content, calls } = await planFor([change(input, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [input]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            {
                code: 'added-file-mode-unproven',
                path: input,
                detail: 'missing create mode 100644 or 100755 summary',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        ['v1 spec', 'src/modules/Sample/__tests__/added.spec.ts'],
        ['src source', SOURCE],
    ])('refuses an added %s whose create-mode summary names another path', async (_label, path) => {
        const summary = 'create mode 100644 src/modules/Sample/models/other-added.ts';
        const { content, calls } = await planFor([change(path, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({
            code: 'added-file-mode-unproven',
            path,
            detail: 'missing create mode 100644 or 100755 summary',
        });
        expect(content.reasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('keeps an added symlink spec at the full fallback for its create mode 120000 summary', async () => {
        const spec = 'src/modules/Sample/__tests__/link.spec.ts';
        const summary = `create mode 120000 ${spec}`;
        const { content, calls } = await planFor([change(spec, 'A')], {
            unitSpecs: [spec, SPEC_OTHER],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            { code: 'diff-summary-change', detail: summary },
            {
                code: 'added-file-mode-unproven',
                path: spec,
                detail: 'missing create mode 100644 or 100755 summary',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('routes a modified path containing a query marker to full without graph selection', async () => {
        const path = 'src/modules/Sample/models/queried.ts?raw';
        const { content, calls } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            {
                code: 'graph-path-unsupported',
                path,
                detail: 'Vitest related query treats ? and # as query or fragment',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('routes an added path containing a fragment marker to full without graph selection', async () => {
        const path = 'src/modules/Sample/models/hashed#fragment.ts';
        const { content, calls } = await planFor([change(path, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [path]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [`create mode 100644 ${path}`],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            {
                code: 'graph-path-unsupported',
                path,
                detail: 'Vitest related query treats ? and # as query or fragment',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('consumes a delete summary for a D record without forcing full', () => {
        const path = 'src/modules/Sample/models/removed.ts';
        const classification = classifyAffectedUnitChanges([change(path, 'D')], [`delete mode 100644 ${path}`]);
        expect(classification.fullReasons).toEqual([]);
        expect(classification.changedSpecs).toEqual([]);
        expect(classification.changedSources).toEqual([]);
        expect(classification.outsideV1Reasons).toEqual([]);
    });

    it('routes a duplicate delete summary for one deleted path to full fallback', () => {
        const path = 'src/modules/Sample/models/removed.ts';
        const summary = `delete mode 100644 ${path}`;
        const classification = classifyAffectedUnitChanges([change(path, 'D')], [summary, summary]);
        expect(classification.fullReasons).toEqual([{ code: 'diff-summary-change', detail: summary }]);
        expect(classification.changedSpecs).toEqual([]);
        expect(classification.changedSources).toEqual([]);
    });

    it('routes contradictory delete modes for one deleted path to full fallback', () => {
        const path = 'src/modules/Sample/models/removed.ts';
        const acceptedSummary = `delete mode 100644 ${path}`;
        const duplicateSummary = `delete mode 100755 ${path}`;
        const classification = classifyAffectedUnitChanges([change(path, 'D')], [acceptedSummary, duplicateSummary]);
        expect(classification.fullReasons).toEqual([{ code: 'diff-summary-change', detail: duplicateSummary }]);
        expect(classification.changedSpecs).toEqual([]);
        expect(classification.changedSources).toEqual([]);
    });

    it('consumes a rename summary and keeps only the new path in changedSources', () => {
        const oldPath = 'src/modules/Sample/models/old.ts';
        const newPath = 'src/modules/Sample/models/new.ts';
        const classification = classifyAffectedUnitChanges(
            [change(oldPath, 'R100'), change(newPath, 'R100')],
            [`rename ${oldPath} => ${newPath} (100%)`]
        );
        expect(classification.fullReasons).toEqual([]);
        expect(classification.changedSources).toEqual([newPath]);
        expect(classification.changedSpecs).toEqual([]);
    });

    it('does not duplicate a copy summary when C records already force full', () => {
        const source = 'src/modules/Sample/models/copy-source.ts';
        const copy = 'src/modules/Sample/models/copy-target.ts';
        const classification = classifyAffectedUnitChanges(
            [change(source, 'C100'), change(copy, 'C100')],
            [`copy ${source} => ${copy} (100%)`]
        );
        expect(classification.fullReasons).toEqual([
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
        ]);
    });

    it('consumes a brace-form rename summary when its expanded paths are represented', () => {
        const oldPath = 'src/modules/Sample/models/old.ts';
        const newPath = 'src/modules/Sample/models/new.ts';
        const classification = classifyAffectedUnitChanges(
            [change(oldPath, 'R083'), change(newPath, 'R083')],
            ['rename src/modules/Sample/models/{old.ts => new.ts} (83%)']
        );
        expect(classification.fullReasons).toEqual([]);
        expect(classification.changedSources).toEqual([newPath]);
        expect(classification.changedSpecs).toEqual([]);
    });

    it('consumes an empty-side brace rename summary when moving a file into a subdirectory', () => {
        const oldPath = 'src/modules/Sample/models/alpha.ts';
        const newPath = 'src/modules/Sample/models/sub/alpha.ts';
        const representedSummary = 'rename src/modules/Sample/models/{ => sub}/alpha.ts (100%)';
        const reversedSummary = 'rename src/modules/Sample/models/{sub => }/alpha.ts (100%)';
        const changes = [change(oldPath, 'R100'), change(newPath, 'R100')];

        const consumed = classifyAffectedUnitChanges(changes, [representedSummary]);
        expect(consumed.fullReasons).toEqual([]);
        expect(consumed.changedSources).toEqual([newPath]);

        const reversed = classifyAffectedUnitChanges(changes, [representedSummary, reversedSummary]);
        expect(reversed.fullReasons).toEqual([{ code: 'diff-summary-change', detail: reversedSummary }]);
    });

    it('consumes an empty-side brace rename summary when moving a file out of a subdirectory', () => {
        const oldPath = 'src/modules/Sample/models/sub/alpha.ts';
        const newPath = 'src/modules/Sample/models/alpha.ts';
        const representedSummary = 'rename src/modules/Sample/models/{sub => }/alpha.ts (100%)';
        const changes = [change(oldPath, 'R100'), change(newPath, 'R100')];

        const consumed = classifyAffectedUnitChanges(changes, [representedSummary]);
        expect(consumed.fullReasons).toEqual([]);
        expect(consumed.changedSources).toEqual([newPath]);

        const duplicated = classifyAffectedUnitChanges(changes, [representedSummary, representedSummary]);
        expect(duplicated.fullReasons).toEqual([{ code: 'diff-summary-change', detail: representedSummary }]);
    });

    it('keeps an extra unmatched rename summary when R records represent only another rename', () => {
        const oldPath = 'src/modules/Sample/models/old.ts';
        const newPath = 'src/modules/Sample/models/new.ts';
        const matchingSummary = `rename ${oldPath} => ${newPath} (100%)`;
        const unmatchedSummary =
            'rename src/modules/Sample/models/extra-old.ts => src/modules/Sample/models/extra-new.ts (91%)';
        const classification = classifyAffectedUnitChanges(
            [change(oldPath, 'R100'), change(newPath, 'R100')],
            [matchingSummary, unmatchedSummary]
        );
        expect(classification.fullReasons).toEqual([{ code: 'diff-summary-change', detail: unmatchedSummary }]);
        expect(classification.changedSources).toEqual([newPath]);
    });

    it('keeps an extra unmatched copy summary when C records represent only another copy', () => {
        const source = 'src/modules/Sample/models/copy-source.ts';
        const copy = 'src/modules/Sample/models/copy-target.ts';
        const matchingSummary = `copy ${source} => ${copy} (100%)`;
        const unmatchedSummary =
            'copy src/modules/Sample/models/extra-source.ts => src/modules/Sample/models/extra-target.ts (75%)';
        const classification = classifyAffectedUnitChanges(
            [change(source, 'C100'), change(copy, 'C100')],
            [matchingSummary, unmatchedSummary]
        );
        expect(classification.fullReasons).toEqual([
            { code: 'diff-summary-change', detail: unmatchedSummary },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
        ]);
    });

    it('consumes rename record endpoints per accepted summary line', () => {
        const firstOld = 'src/modules/Sample/models/rename-a.ts';
        const firstNew = 'src/modules/Sample/models/rename-b.ts';
        const secondOld = 'src/modules/Sample/models/rename-c.ts';
        const secondNew = 'src/modules/Sample/models/rename-d.ts';
        const firstSummary = `rename ${firstOld} => ${firstNew} (100%)`;
        const secondSummary = `rename ${secondOld} => ${secondNew} (100%)`;
        const reusedSummary = `rename ${firstOld} => ${secondNew} (50%)`;
        const classification = classifyAffectedUnitChanges(
            [change(firstOld, 'R100'), change(firstNew, 'R100'), change(secondOld, 'R100'), change(secondNew, 'R100')],
            [firstSummary, secondSummary, reusedSummary]
        );
        expect(classification.fullReasons).toEqual([{ code: 'diff-summary-change', detail: reusedSummary }]);
        expect(classification.changedSources).toEqual([firstNew, secondNew]);
    });

    it('consumes one endpoint set for forward and reversed rename summaries', () => {
        const oldPath = 'src/modules/Sample/models/rename-from.ts';
        const newPath = 'src/modules/Sample/models/rename-to.ts';
        const forwardSummary = `rename ${oldPath} => ${newPath} (100%)`;
        const reversedSummary = `rename ${newPath} => ${oldPath} (100%)`;
        const classification = classifyAffectedUnitChanges(
            [change(oldPath, 'R100'), change(newPath, 'R100')],
            [forwardSummary, reversedSummary]
        );
        expect(classification.fullReasons).toEqual([{ code: 'diff-summary-change', detail: reversedSummary }]);
        expect(classification.changedSources).toEqual([newPath]);
    });

    it('consumes one endpoint set for forward and reversed copy summaries', () => {
        const source = 'src/modules/Sample/models/copy-from.ts';
        const copy = 'src/modules/Sample/models/copy-to.ts';
        const forwardSummary = `copy ${source} => ${copy} (100%)`;
        const reversedSummary = `copy ${copy} => ${source} (100%)`;
        const classification = classifyAffectedUnitChanges(
            [change(source, 'C100'), change(copy, 'C100')],
            [forwardSummary, reversedSummary]
        );
        expect(classification.fullReasons).toEqual([
            { code: 'diff-summary-change', detail: reversedSummary },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
        ]);
    });

    it('consumes an empty-side brace copy summary when copying a file into a subdirectory', () => {
        const source = 'src/modules/Sample/models/alpha.ts';
        const copy = 'src/modules/Sample/models/sub/alpha.ts';
        const representedSummary = 'copy src/modules/Sample/models/{ => sub}/alpha.ts (100%)';
        const reversedSummary = 'copy src/modules/Sample/models/{sub => }/alpha.ts (100%)';
        const changes = [change(source, 'C100'), change(copy, 'C100')];

        const consumed = classifyAffectedUnitChanges(changes, [representedSummary]);
        expect(consumed.fullReasons).toEqual([
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
        ]);

        const reversed = classifyAffectedUnitChanges(changes, [representedSummary, reversedSummary]);
        expect(reversed.fullReasons).toEqual([
            { code: 'diff-summary-change', detail: reversedSummary },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
        ]);
    });

    it('consumes an empty-side brace copy summary when copying a file out of a subdirectory', () => {
        const source = 'src/modules/Sample/models/sub/alpha.ts';
        const copy = 'src/modules/Sample/models/alpha.ts';
        const representedSummary = 'copy src/modules/Sample/models/{sub => }/alpha.ts (100%)';
        const changes = [change(source, 'C100'), change(copy, 'C100')];

        const consumed = classifyAffectedUnitChanges(changes, [representedSummary]);
        expect(consumed.fullReasons).toEqual([
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
        ]);

        const duplicated = classifyAffectedUnitChanges(changes, [representedSummary, representedSummary]);
        expect(duplicated.fullReasons).toEqual([
            { code: 'diff-summary-change', detail: representedSummary },
            { code: 'change-status-not-modified', path: copy, detail: 'C100' },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
        ]);
    });

    it('consumes copy record endpoints per accepted summary line', () => {
        const firstSource = 'src/modules/Sample/models/copy-a.ts';
        const firstCopy = 'src/modules/Sample/models/copy-b.ts';
        const secondSource = 'src/modules/Sample/models/copy-c.ts';
        const secondCopy = 'src/modules/Sample/models/copy-d.ts';
        const firstSummary = `copy ${firstSource} => ${firstCopy} (100%)`;
        const secondSummary = `copy ${secondSource} => ${secondCopy} (100%)`;
        const reusedSummary = `copy ${firstSource} => ${secondCopy} (50%)`;
        const classification = classifyAffectedUnitChanges(
            [
                change(firstSource, 'C100'),
                change(firstCopy, 'C100'),
                change(secondSource, 'C100'),
                change(secondCopy, 'C100'),
            ],
            [firstSummary, secondSummary, reusedSummary]
        );
        expect(classification.fullReasons).toEqual([
            { code: 'diff-summary-change', detail: reusedSummary },
            { code: 'change-status-not-modified', path: firstSource, detail: 'C100' },
            { code: 'change-status-not-modified', path: firstCopy, detail: 'C100' },
            { code: 'change-status-not-modified', path: secondSource, detail: 'C100' },
            { code: 'change-status-not-modified', path: secondCopy, detail: 'C100' },
        ]);
    });

    it('supports multiple copies sharing one source through endpoint counts', () => {
        const source = 'src/modules/Sample/models/copy-shared.ts';
        const firstCopy = 'src/modules/Sample/models/copy-first.ts';
        const secondCopy = 'src/modules/Sample/models/copy-second.ts';
        const firstSummary = `copy ${source} => ${firstCopy} (100%)`;
        const secondSummary = `copy ${source} => ${secondCopy} (100%)`;
        const classification = classifyAffectedUnitChanges(
            [change(source, 'C100'), change(firstCopy, 'C100'), change(source, 'C100'), change(secondCopy, 'C100')],
            [firstSummary, secondSummary]
        );
        expect(classification.fullReasons).toEqual([
            { code: 'change-status-not-modified', path: firstCopy, detail: 'C100' },
            { code: 'change-status-not-modified', path: secondCopy, detail: 'C100' },
            { code: 'change-status-not-modified', path: source, detail: 'C100' },
        ]);
    });

    it.each<[string, ChangedRecord[], string]>([
        [
            'rename without a percentage',
            [change('src/modules/Sample/models/old.ts', 'R100'), change('src/modules/Sample/models/new.ts', 'R100')],
            'rename src/modules/Sample/models/old.ts => src/modules/Sample/models/new.ts',
        ],
        [
            'rename with multiple arrows',
            [change('src/modules/Sample/models/old.ts', 'R100'), change('src/modules/Sample/models/new.ts', 'R100')],
            'rename src/modules/Sample/models/old.ts => src/modules/Sample/models/new.ts => src/modules/Sample/models/other.ts (100%)',
        ],
        [
            'rename with quoted paths',
            [change('src/modules/Sample/models/old.ts', 'R100'), change('src/modules/Sample/models/new.ts', 'R100')],
            'rename "src/modules/Sample/models/old.ts" => "src/modules/Sample/models/new.ts" (100%)',
        ],
        [
            'rename with an unclosed brace',
            [change('src/modules/Sample/models/old.ts', 'R100'), change('src/modules/Sample/models/new.ts', 'R100')],
            'rename src/modules/Sample/models/{old.ts => new.ts (100%)',
        ],
        [
            'brace rename with multiple arrows',
            [change('src/modules/Sample/models/old.ts', 'R100'), change('src/modules/Sample/models/new.ts', 'R100')],
            'rename src/modules/Sample/models/{old.ts => new.ts => other.ts} (100%)',
        ],
        [
            'copy without a percentage',
            [
                change('src/modules/Sample/models/copy-source.ts', 'C100'),
                change('src/modules/Sample/models/copy-target.ts', 'C100'),
            ],
            'copy src/modules/Sample/models/copy-source.ts => src/modules/Sample/models/copy-target.ts',
        ],
        [
            'copy with multiple arrows',
            [
                change('src/modules/Sample/models/copy-source.ts', 'C100'),
                change('src/modules/Sample/models/copy-target.ts', 'C100'),
            ],
            'copy src/modules/Sample/models/copy-source.ts => src/modules/Sample/models/copy-target.ts => src/modules/Sample/models/copy-other.ts (100%)',
        ],
        [
            'copy with quoted paths',
            [
                change('src/modules/Sample/models/copy-source.ts', 'C100'),
                change('src/modules/Sample/models/copy-target.ts', 'C100'),
            ],
            'copy "src/modules/Sample/models/copy-source.ts" => "src/modules/Sample/models/copy-target.ts" (100%)',
        ],
    ])('keeps an unparseable %s summary as a fallback beside matching records', (_label, changes, summary) => {
        const classification = classifyAffectedUnitChanges(changes, [summary]);
        expect(classification.fullReasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
    });

    it.each<[string, ChangedRecord[]]>([
        ['create mode 100644 src/modules/Sample/models/other-added.ts', [change(SOURCE, 'A')]],
        [
            'delete mode 100644 src/modules/Sample/models/other-deleted.ts',
            [change('src/modules/Sample/models/deleted.ts', 'D')],
        ],
        ['rename src/modules/Sample/models/from.ts => src/modules/Sample/models/to.ts (100%)', [change(SOURCE, 'A')]],
        ['copy src/modules/Sample/models/from.ts => src/modules/Sample/models/to.ts (100%)', [change(SOURCE, 'A')]],
    ])('still falls back for an unrepresented summary line %s', (summary, changes) => {
        const classification = classifyAffectedUnitChanges(changes, [summary]);
        expect(classification.fullReasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
    });

    it.each(['120000', '160000'])('routes an added entry with create mode %s to full fallback', async (mode) => {
        const summary = `create mode ${mode} ${SOURCE}`;
        const { content, calls } = await planFor([change(SOURCE, 'A')], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            { code: 'diff-summary-change', detail: summary },
            {
                code: 'added-file-mode-unproven',
                path: SOURCE,
                detail: 'missing create mode 100644 or 100755 summary',
            },
        ]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(calls.affected).toEqual([]);
    });

    it('routes a mode-change diff summary to full fallback', async () => {
        const summary = 'mode change 100644 => 100755 src/modules/Sample/models/alpha.ts';
        const { content, calls } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toContainEqual({ code: 'diff-summary-change', detail: summary });
        expect(calls.affected).toEqual([]);
    });

    it('plans PR #9166 clip-editing deletions alongside modified files as affected', async () => {
        const deletedOrigin = 'src/modules/Arrangement/useCases/clipEditing/trimmedLoopOriginBeat.ts';
        const deletedMidi = 'src/modules/Arrangement/useCases/clipEditing/trimmedMidiOffset.ts';
        const modifiedClip = 'src/modules/Arrangement/useCases/clipEditing/projectClipFields.ts';
        const modifiedRevert = 'src/modules/Command/useCases/revertAction.ts';
        const modifiedReplay = 'src/modules/Command/useCases/executeAppActionReplayContext.ts';
        const specRevert = 'src/modules/Command/useCases/__tests__/revertAction.spec.ts';
        const specClip = 'src/modules/Arrangement/useCases/clipEditing/__tests__/projectClipFields.spec.ts';
        const specReplay = 'src/modules/Command/useCases/__tests__/executeAppActionReplayContext.spec.ts';
        const expectedSpecs = [specClip, specReplay, specRevert];
        const { content, calls } = await planFor(
            [
                change(deletedOrigin, 'D'),
                change(deletedMidi, 'D'),
                change(modifiedClip),
                change(modifiedRevert),
                change(modifiedReplay),
            ],
            {
                unitSpecs: [specRevert, specClip, specReplay, SPEC_OTHER],
                selectedByPath: {
                    [modifiedClip]: [specClip],
                    [modifiedRevert]: [specRevert],
                    [modifiedReplay]: [specReplay],
                },
                combined: expectedSpecs,
                diffSummary: [`delete mode 100644 ${deletedOrigin}`, `delete mode 100644 ${deletedMidi}`],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual(expectedSpecs);
        expect(calls.affected).toEqual([[modifiedClip, modifiedReplay, modifiedRevert]]);
        expect(calls.affected[0]).not.toContain(deletedOrigin);
        expect(calls.affected[0]).not.toContain(deletedMidi);
    });

    it('plans PR #10513 Gluten component and spec deletions alongside modified files as affected', async () => {
        const deletedHistory = 'src/modules/Gluten/presentations/components/GrHistory.tsx';
        const deletedMeter = 'src/modules/Gluten/presentations/components/GrMeter.tsx';
        const deletedHistorySpec = 'src/modules/Gluten/presentations/components/__tests__/GrHistory.spec.tsx';
        const deletedMeterSpec = 'src/modules/Gluten/presentations/components/__tests__/GrMeter.spec.tsx';
        const modifiedUndo = 'src/modules/Gluten/useCases/glutenParamBridge/glutenParameterUndo.ts';
        const modifiedResting = 'src/modules/Gluten/useCases/glutenParamBridge/restingGlutenValue.ts';
        const specUndo =
            'src/modules/Gluten/useCases/glutenParamBridge/__tests__/glutenParameterUndo.integration.spec.ts';
        const specResting = 'src/modules/Gluten/useCases/glutenParamBridge/__tests__/restingGlutenValue.spec.ts';
        const expectedSpecs = [specUndo, specResting];
        const { content, calls } = await planFor(
            [
                change(deletedHistory, 'D'),
                change(deletedMeter, 'D'),
                change(deletedHistorySpec, 'D'),
                change(deletedMeterSpec, 'D'),
                change(modifiedUndo),
                change(modifiedResting),
            ],
            {
                unitSpecs: [specUndo, specResting, SPEC_OTHER],
                selectedByPath: {
                    [modifiedUndo]: [specUndo],
                    [modifiedResting]: [specResting],
                },
                combined: expectedSpecs,
                diffSummary: [
                    `delete mode 100644 ${deletedHistory}`,
                    `delete mode 100644 ${deletedMeter}`,
                    `delete mode 100644 ${deletedHistorySpec}`,
                    `delete mode 100644 ${deletedMeterSpec}`,
                ],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual(expectedSpecs);
        expect(calls.affected).toEqual([[modifiedUndo, modifiedResting]]);
        for (const deleted of [deletedHistory, deletedMeter, deletedHistorySpec, deletedMeterSpec]) {
            expect(calls.affected[0]).not.toContain(deleted);
        }
    });

    it('plans PR #10548 Fermenter rename, deletions and added spec as affected', async () => {
        const oldControls = 'src/modules/Fermenter/presentations/views/FermenterEngineControls.tsx';
        const newControls = 'src/modules/Fermenter/presentations/components/EngineControls.tsx';
        const deletedEq = 'src/modules/Fermenter/presentations/components/EqPanel.tsx';
        const deletedMacro = 'src/modules/Fermenter/presentations/components/MacroMatrixEditor.tsx';
        const deletedMacroSpec = 'src/modules/Fermenter/presentations/components/__tests__/MacroMatrixEditor.spec.tsx';
        const addedSpec = 'src/modules/Fermenter/models/__tests__/FermenterWaveEngine.spec.ts';
        const { content, calls } = await planFor(
            [
                change(oldControls, 'R056'),
                change(newControls, 'R056'),
                change(deletedEq, 'D'),
                change(deletedMacro, 'D'),
                change(deletedMacroSpec, 'D'),
                change(addedSpec, 'A'),
            ],
            {
                unitSpecs: [addedSpec, SPEC_A],
                selectedByPath: { [newControls]: [addedSpec] },
                combined: [addedSpec],
                diffSummary: [
                    'rename src/modules/Fermenter/presentations/{views/FermenterEngineControls.tsx => components/EngineControls.tsx} (56%)',
                    `delete mode 100644 ${deletedEq}`,
                    `delete mode 100644 ${deletedMacro}`,
                    `delete mode 100644 ${deletedMacroSpec}`,
                    `create mode 100644 ${addedSpec}`,
                ],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([addedSpec]);
        expect(calls.affected).toEqual([[addedSpec, newControls]]);
        for (const dropped of [oldControls, deletedEq, deletedMacro, deletedMacroSpec]) {
            expect(calls.affected[0]).not.toContain(dropped);
        }
    });

    it.each([
        ['source', 'src/modules/Sample/models/removed.ts'],
        ['spec', 'src/modules/Sample/__tests__/removed.spec.ts'],
    ])('plans a standalone deleted %s as not-applicable with no-selected-specs', async (_label, path) => {
        const { content, calls } = await planFor([change(path, 'D')], {
            unitSpecs: [SPEC_A],
            diffSummary: [`delete mode 100644 ${path}`],
        });
        expect(content.outcome).toBe('not-applicable');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.reasons).toEqual([{ code: 'no-selected-specs' }]);
        expect(calls.affected).toEqual([]);
    });

    it('queries only new paths for edited source and spec renames', async () => {
        const oldSource = 'src/modules/Sample/models/beforeEdit.ts';
        const newSource = 'src/modules/Sample/models/afterEdit.ts';
        const oldSpec = 'src/modules/Sample/__tests__/beforeEdit.spec.ts';
        const newSpec = 'src/modules/Sample/__tests__/afterEdit.spec.ts';
        const { content, calls } = await planFor(
            [change(oldSource, 'R075'), change(newSource, 'R075'), change(oldSpec, 'R090'), change(newSpec, 'R090')],
            {
                unitSpecs: [SPEC_A, newSpec],
                selectedByPath: { [newSource]: [SPEC_A] },
                combined: [SPEC_A],
                diffSummary: [`rename ${oldSource} => ${newSource} (75%)`, `rename ${oldSpec} => ${newSpec} (90%)`],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([newSpec, SPEC_A].sort());
        expect(calls.affected).toEqual([[newSpec, newSource].sort()]);
    });

    it('keeps the lockfile full reason when paired with a deletion without change-status-not-modified', async () => {
        const deleted = 'src/modules/Sample/models/removed.ts';
        const { content, calls } = await planFor([change(deleted, 'D'), change('pnpm-lock.yaml')], {
            unitSpecs: [SPEC_A],
            diffSummary: [`delete mode 100644 ${deleted}`],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code: 'global-config-input', path: 'pnpm-lock.yaml' }]);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        ['package.json', 'global-config-input'],
        ['src/setupTests.ts', 'test-runner-input'],
    ])('forces full when deleting guarded file %s', async (path, code) => {
        const { content, calls } = await planFor([change(path, 'D')], {
            unitSpecs: [SPEC_A],
            diffSummary: [`delete mode 100644 ${path}`],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code, path }]);
        expect(calls.affected).toEqual([]);
    });

    it.each([
        [
            'from guarded src/setupTests.ts',
            'src/setupTests.ts',
            'src/other.ts',
            'src/setupTests.ts',
            'test-runner-input',
        ],
        ['to guarded src/setupTests.ts', 'src/other.ts', 'src/setupTests.ts', 'src/setupTests.ts', 'test-runner-input'],
        ['from guarded package.json', 'package.json', 'package.backup.json', 'package.json', 'global-config-input'],
        ['to guarded package.json', 'package.backup.json', 'package.json', 'package.json', 'global-config-input'],
    ])('forces full when renaming %s', async (_label, oldPath, newPath, guardedPath, code) => {
        const { content, calls } = await planFor([change(oldPath, 'R100'), change(newPath, 'R100')], {
            unitSpecs: [SPEC_A],
            diffSummary: [`rename ${oldPath} => ${newPath} (100%)`],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code, path: guardedPath }]);
        expect(calls.affected).toEqual([]);
    });

    it.each(['120000', '160000'])('forces full via diff-summary-change when deleting mode %s', async (mode) => {
        const path = 'src/modules/Sample/models/special-entry';
        const summary = `delete mode ${mode} ${path}`;
        const { content, calls } = await planFor([change(path, 'D')], {
            unitSpecs: [SPEC_A],
            diffSummary: [summary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([
            { code: 'diff-summary-change', detail: summary },
            { code: 'change-status-not-modified', path, detail: 'D' },
        ]);
        expect(calls.affected).toEqual([]);
    });

    it('forces full when a D record lacks a regular delete mode summary', async () => {
        const path = 'src/modules/Sample/models/removed.ts';
        const { content, calls } = await planFor([change(path, 'D')], {
            unitSpecs: [SPEC_A],
            diffSummary: [],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code: 'change-status-not-modified', path, detail: 'D' }]);
        expect(calls.affected).toEqual([]);
    });

    it.each(['src/modules/Sample/models/queried.ts?raw', 'src/modules/Sample/models/hashed#fragment.ts'])(
        'forces full via graph-path-unsupported when renaming to %s',
        async (newPath) => {
            const oldPath = 'src/modules/Sample/models/plain.ts';
            const { content, calls } = await planFor([change(oldPath, 'R100'), change(newPath, 'R100')], {
                unitSpecs: [SPEC_A],
                diffSummary: [`rename ${oldPath} => ${newPath} (100%)`],
            });
            expect(content.outcome).toBe('full');
            expect(content.reasons).toEqual([
                {
                    code: 'graph-path-unsupported',
                    path: newPath,
                    detail: 'Vitest related query treats ? and # as query or fragment',
                },
            ]);
            expect(calls.affected).toEqual([]);
        }
    );

    it('forces full via diff-summary-change when a rename also carries a mode change summary', async () => {
        const oldPath = 'src/modules/Sample/models/old.ts';
        const newPath = 'src/modules/Sample/models/new.ts';
        const modeSummary = `mode change 100644 => 100755 ${newPath}`;
        const { content, calls } = await planFor([change(oldPath, 'R080'), change(newPath, 'R080')], {
            unitSpecs: [SPEC_A],
            diffSummary: [`rename ${oldPath} => ${newPath} (80%)`, modeSummary],
        });
        expect(content.outcome).toBe('full');
        expect(content.reasons).toEqual([{ code: 'diff-summary-change', detail: modeSummary }]);
        expect(calls.affected).toEqual([]);
    });

    it('drops only the initial source in a chained rename and queries both destination paths', async () => {
        const pathA = 'src/modules/Sample/models/a.ts';
        const pathB = 'src/modules/Sample/models/b.ts';
        const pathC = 'src/modules/Sample/models/c.ts';
        const { content, calls } = await planFor(
            [change(pathA, 'R100'), change(pathB, 'R100'), change(pathB, 'R090'), change(pathC, 'R090')],
            {
                unitSpecs: [SPEC_A, SPEC_B],
                selectedByPath: { [pathB]: [SPEC_A], [pathC]: [SPEC_B] },
                combined: [SPEC_A, SPEC_B],
                diffSummary: [`rename ${pathA} => ${pathB} (100%)`, `rename ${pathB} => ${pathC} (90%)`],
            }
        );
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([SPEC_A, SPEC_B]);
        expect(calls.affected).toEqual([[pathB, pathC]]);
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
        expect(calls.affected).toEqual([]);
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
        expect(calls.affected).toEqual([]);
    });

    it('routes a changed src source with no covering spec to not-applicable, never affected success', async () => {
        const path = 'src/modules/Sample/models/unreferenced.ts';
        const { content, calls } = await planFor([change(path)], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([{ code: 'no-covering-spec', path }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.selectedCount).toBe(0);
        expect(content.affectedCount).toBe(0);
        expect(calls.affected).toEqual([[path]]);
    });

    it('keeps a small selection of up to 120 unmeasured specs in a single shard', async () => {
        const specs = Array.from(
            { length: SINGLE_SHARD_MAX_SPECS },
            (_, index) => `src/small/__tests__/spec${String(index).padStart(3, '0')}.spec.ts`
        );
        const source = 'src/small/source.ts';
        const { content } = await planFor([change(source)], {
            unitSpecs: specs,
            selectedByPath: { [source]: specs },
            combined: specs,
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedCount).toBe(SINGLE_SHARD_MAX_SPECS);
        expect(content.affectedCount).toBe(SINGLE_SHARD_MAX_SPECS);
        expect(content.selectedSpecs).toEqual(specs);
        expect(content.shards).toHaveLength(1);
        expect(content.shards[0]).toEqual({
            index: 1,
            specs,
            estimatedMs: SINGLE_SHARD_MAX_SPECS * BASE_UNIT_SPEC_COST_MS,
        });
    });

    it('partitions 260 unmeasured specs across 3 balanced shards without cutting', async () => {
        const specs = Array.from(
            { length: 260 },
            (_, index) => `src/medium/__tests__/spec${String(index).padStart(3, '0')}.spec.ts`
        );
        const source = 'src/medium/source.ts';
        const options = {
            unitSpecs: specs,
            selectedByPath: { [source]: specs },
            combined: specs,
        };
        const { content, calls } = await planFor([change(source)], options);
        expect(content.outcome).toBe('affected');
        expect(content.affectedCount).toBe(260);
        expect(content.selectedCount).toBe(260);
        expect(content.selectedSpecs).toEqual(specs);
        expect(content.shards).toHaveLength(3);
        expect(content.shards.map((shard) => shard.specs.length)).toEqual([87, 87, 86]);
        expect(content.shards.flatMap((shard) => shard.specs).sort()).toEqual(specs);
        expect(calls.affected).toEqual([[source]]);

        const repeated = await planFor([change(source)], options);
        expect(sealAffectedUnitPlan(repeated.content)).toEqual(sealAffectedUnitPlan(content));
    });

    it.each([
        {
            label: '#10196 restore track fan-out',
            total: 2_423,
            requiredSpecs: [
                'src/modules/Arrangement/handlers/restore/__tests__/handleRestoreTrack.spec.ts',
                'src/modules/Arrangement/handlers/restore/__tests__/guardedTrackRestores.spec.ts',
            ],
            source: 'src/modules/Arrangement/handlers/restore/handleRestoreTrack.ts',
        },
        {
            label: '#10886 audio buffer cache fan-out',
            total: 2_124,
            requiredSpecs: ['src/modules/AudioEngine/stores/__tests__/audioBufferCacheBase64Surface.spec.ts'],
            source: 'src/modules/AudioEngine/stores/audioBufferCache.ts',
        },
        {
            label: '#10849 class merge tokens fan-out',
            total: 552,
            requiredSpecs: ['src/utils/__tests__/classMergeTokens.spec.ts'],
            source: 'src/utils/classMerge.ts',
        },
        {
            label: '#10866 agent graph boundary fan-out',
            total: 2_393,
            requiredSpecs: ['src/modules/AiRuntime/useCases/__tests__/agentGraphBoundary.spec.ts'],
            source: 'src/modules/AiRuntime/useCases/agentGraph.ts',
        },
    ])(
        'selects every affected spec without cutting and shards $label ($total specs)',
        async ({ total, requiredSpecs, source }) => {
            const generatedCount = total - requiredSpecs.length;
            const generatedSpecs = Array.from(
                { length: generatedCount },
                (_, index) => `src/fanout/__tests__/spec${String(index).padStart(4, '0')}.spec.ts`
            );
            const allSpecs = [...requiredSpecs, ...generatedSpecs].sort();
            const { content } = await planFor([change(source)], {
                unitSpecs: allSpecs,
                selectedByPath: { [source]: allSpecs },
                combined: allSpecs,
            });
            expect(content.outcome).toBe('affected');
            expect(content.affectedCount).toBe(total);
            expect(content.selectedCount).toBe(total);
            expect(content.selectedSpecs).toEqual(allSpecs);
            expect(content.shards.length).toBeGreaterThan(1);
            expect(content.shards.length).toBeLessThanOrEqual(MAX_AFFECTED_UNIT_SHARDS);

            const shardAssignments = new Map<string, number>();
            for (const shard of content.shards) {
                expect(shard.specs.length).toBeGreaterThan(0);
                for (const spec of shard.specs) {
                    expect(shardAssignments.has(spec)).toBe(false);
                    shardAssignments.set(spec, shard.index);
                }
            }
            expect(shardAssignments.size).toBe(total);
            for (const required of requiredSpecs) {
                expect(content.selectedSpecs).toContain(required);
                expect(shardAssignments.has(required)).toBe(true);
            }
            const counts = content.shards.map((shard) => shard.specs.length);
            expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
        }
    );

    it('selects an oversized measured spec alone in its own single shard', async () => {
        const expensive = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
        expect(estimateAffectedUnitSpecCostMs(expensive)).toBe(1_236_000);
        expect(estimateAffectedUnitSpecCostMs('src/not-in-duration-map.spec.ts')).toBe(BASE_UNIT_SPEC_COST_MS);
        const { content, calls } = await planFor([change(expensive)], {
            unitSpecs: [expensive],
            selectedByPath: { [expensive]: [expensive] },
            combined: [expensive],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([expensive]);
        expect(content.selectedCount).toBe(1);
        expect(content.affectedCount).toBe(1);
        expect(content.shards).toEqual([{ index: 1, specs: [expensive], estimatedMs: 1_236_000 }]);
        expect(calls.affected).toEqual([[expensive]]);
    });

    it('isolates an oversized spec on its own shard when paired with cheaper affected specs', async () => {
        const expensive = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
        const expensiveSource = 'src/modules/AiRuntime/models/expensive-mixed.ts';
        const { content, calls } = await planFor([change(expensiveSource)], {
            unitSpecs: [expensive, SPEC_B, SPEC_A],
            selectedByPath: { [expensiveSource]: [expensive, SPEC_B, SPEC_A] },
            combined: [expensive, SPEC_B, SPEC_A],
        });
        expect(content.outcome).toBe('affected');
        expect(content.affectedCount).toBe(3);
        expect(content.selectedCount).toBe(3);
        expect(content.selectedSpecs).toEqual([expensive, SPEC_A, SPEC_B].sort());
        expect(content.shards).toEqual([
            { index: 1, specs: [expensive], estimatedMs: 1_236_000 },
            { index: 2, specs: [SPEC_A, SPEC_B].sort(), estimatedMs: 2 * BASE_UNIT_SPEC_COST_MS },
        ]);
        expect(calls.affected).toEqual([[expensiveSource]]);
    });

    it('caps shards at 8 and assigns all specs without empty shards when 8 or more specs are oversized', async () => {
        const oversizedSpecs = Array.from({ length: 9 }, (_, index) => `src/oversized/__tests__/heavy${index}.spec.ts`);
        const regularSpecs = [SPEC_A, SPEC_B, SPEC_OTHER];
        const allSpecs = [...oversizedSpecs, ...regularSpecs].sort();
        const originalGet = prUnitTestDurationsMs.get.bind(prUnitTestDurationsMs);
        const durationSpy = vi.spyOn(prUnitTestDurationsMs, 'get').mockImplementation((path) => {
            if (oversizedSpecs.includes(path)) {
                return TARGET_AFFECTED_UNIT_SHARD_MS + 10_000;
            }
            return originalGet(path);
        });
        try {
            const source = 'src/oversized/source.ts';
            const { content } = await planFor([change(source)], {
                unitSpecs: allSpecs,
                selectedByPath: { [source]: allSpecs },
                combined: allSpecs,
            });
            expect(content.outcome).toBe('affected');
            expect(content.selectedCount).toBe(allSpecs.length);
            expect(content.shards).toHaveLength(MAX_AFFECTED_UNIT_SHARDS);
            for (const shard of content.shards) {
                expect(shard.specs.length).toBeGreaterThan(0);
            }
            expect(content.shards.flatMap((shard) => shard.specs).sort()).toEqual(allSpecs);
        } finally {
            durationSpy.mockRestore();
        }
    });

    it('turns a selectAffected failure into an error outcome', async () => {
        const { content, calls } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            failSelection: true,
        });
        expect(content.outcome).toBe('error');
        expect(content.reasons).toContainEqual(
            expect.objectContaining({ code: 'graph-selection-failed', detail: 'graph selection failed' })
        );
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBeNull();
        expect(calls.affected).toEqual([[SOURCE]]);
    });

    it('plans a mixed covered and uncovered change as partial without claiming graph coverage for the uncovered source', async () => {
        const uncovered = 'src/modules/Sample/models/uncovered.ts';
        const { content, calls } = await planFor([change(SOURCE), change(uncovered)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('partial');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.selectedCount).toBe(1);
        expect(content.affectedCount).toBe(1);
        expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: uncovered });
        expect(content.reasons).toContainEqual({ code: 'graph-affected', path: SOURCE });
        expect(content.reasons).not.toContainEqual({ code: 'graph-affected', path: uncovered });
        expect(calls.affected).toEqual([[SOURCE, uncovered].sort()]);
    });

    it('marks a changed v1 spec outside the collected population as a coverage gap in a partial plan', async () => {
        const notCollected = 'src/modules/Sample/__tests__/notCollected.spec.ts';
        const { content, calls } = await planFor([change(SOURCE), change(notCollected)], {
            unitSpecs: [SPEC_A],
            selectedByPath: { [SOURCE]: [SPEC_A] },
            combined: [SPEC_A],
        });
        expect(content.outcome).toBe('partial');
        expect(content.selectedSpecs).toEqual([SPEC_A]);
        expect(content.selectedCount).toBe(1);
        expect(content.affectedCount).toBe(1);
        expect(content.reasons).toContainEqual({ code: 'changed-spec-not-collected', path: notCollected });
        expect(content.reasons).not.toContainEqual({ code: 'changed-spec-selected', path: notCollected });
        expect(calls.affected).toEqual([[SOURCE, notCollected].sort()]);
    });

    it('plans a changed v1 spec outside the collected population alone as not-applicable', async () => {
        const notCollected = 'src/modules/Sample/__tests__/notCollected.spec.ts';
        const { content, calls } = await planFor([change(notCollected)], { unitSpecs: [SPEC_A] });
        expect(content.outcome).toBe('not-applicable');
        expect(content.reasons).toEqual([{ code: 'changed-spec-not-collected', path: notCollected }]);
        expect(content.selectedSpecs).toEqual([]);
        expect(content.affectedCount).toBe(0);
        expect(calls.affected).toEqual([[notCollected]]);
    });

    it('selects all changed and affected v1 specs regardless of sort position or duration', async () => {
        const changedSpec = 'src/budget/__tests__/zz-changed.spec.ts';
        const specs = [
            ...Array.from(
                { length: 450 },
                (_, index) => `src/budget/__tests__/spec${String(index).padStart(3, '0')}.spec.ts`
            ),
            changedSpec,
        ];
        expect([...specs].sort()).toEqual(specs);
        const source = 'src/budget/source.ts';
        const { content, calls } = await planFor([change(source), change(changedSpec, 'M')], {
            unitSpecs: specs,
            selectedByPath: { [source]: specs },
            combined: specs,
        });
        expect(content.outcome).toBe('affected');
        expect(content.affectedCount).toBe(specs.length);
        expect(content.selectedCount).toBe(specs.length);
        expect(content.selectedSpecs).toEqual(specs);
        expect(content.shards).toHaveLength(4);
        expect(content.reasons).toContainEqual({ code: 'changed-spec-selected', path: changedSpec });
        expect(calls.affected).toEqual([[source, changedSpec].sort()]);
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

    it('renders full, not-applicable and error summaries and annotations with honest failure copy', async () => {
        const { content: fullContent } = await planFor([change('scripts/prAffectedUnitRules.ts')], {
            unitSpecs: [SPEC_A],
        });
        const full = sealAffectedUnitPlan(fullContent);
        expect(full.outcome).toBe('full');
        expect(full.affectedCount).toBeNull();
        const fullSummary = renderAffectedUnitStepSummary(full);
        expect(fullSummary).toContain('required execution');
        expect(fullSummary).toContain(
            'A full-suite safety fallback is required. This bounded job runs no unit tests and is not a passing affected-unit result or affected success; the gate must record it as full, not affected success. The execution step fails closed without launching a full suite, and Nightly owns the complete unit suite and coverage.'
        );
        const fullAnnotations = renderAffectedUnitAnnotations(full);
        expect(fullAnnotations).toHaveLength(1);
        expect(fullAnnotations[0]).toContain('::warning title=Affected unit tests::');
        expect(fullAnnotations[0]).toContain('Full-unit selection required');
        expect(fullAnnotations[0]).toContain(
            'This bounded job runs no unit tests and is not a passing affected-unit result'
        );
        expect(fullAnnotations[0]).toContain('the gate must record it as full, not affected success');
        expect(fullAnnotations[0]).toContain('Nightly owns the complete unit suite');

        const uncovered = 'src/modules/Sample/models/uncovered.ts';
        const { content: notApplicableContent } = await planFor([change(uncovered)], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        const notApplicable = sealAffectedUnitPlan(notApplicableContent);
        expect(notApplicable.outcome).toBe('not-applicable');
        expect(notApplicable.affectedCount).toBe(0);
        const notApplicableSummary = renderAffectedUnitStepSummary(notApplicable);
        expect(notApplicableSummary).toContain(
            'No v1 unit coverage was selected for these changes. The execution step runs no unit tests and fails closed; this is not a passing test result or affected success.'
        );
        expect(notApplicableSummary).not.toContain('No v1 `src/**` unit input changed');
        expect(notApplicableSummary).toContain('`no-covering-spec`');
        const notApplicableAnnotations = renderAffectedUnitAnnotations(notApplicable);
        expect(notApplicableAnnotations).toHaveLength(1);
        expect(notApplicableAnnotations[0]).toContain(
            '::notice title=Affected unit tests::No v1 unit coverage was selected'
        );
        expect(notApplicableAnnotations[0]).toContain('not a passing test result or affected success');
        expect(notApplicableAnnotations[0]).toContain('The gate must record it as not-applicable');
        expect(notApplicableAnnotations[0]).toContain('Nightly owns the complete unit suite');

        const { content: docsContent } = await planFor([change('README.md')], { unitSpecs: [SPEC_A] });
        const docs = sealAffectedUnitPlan(docsContent);
        expect(docs.outcome).toBe('not-applicable');
        const docsSummary = renderAffectedUnitStepSummary(docs);
        expect(docsSummary).toContain('`outside-v1-scope`');
        expect(docsSummary).not.toContain('`no-covering-spec`');
        expect(docsSummary).not.toContain('No v1 `src/**` unit input changed');

        const { content: errorContent } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            failSelection: true,
        });
        const error = sealAffectedUnitPlan(errorContent);
        expect(error.outcome).toBe('error');
        expect(renderAffectedUnitStepSummary(error)).toContain(
            'The plan failed. The execution step fails closed; the condition is not converted into a fallback, a not-applicable result or a pass.'
        );
        const errorAnnotations = renderAffectedUnitAnnotations(error);
        expect(errorAnnotations).toHaveLength(1);
        expect(errorAnnotations[0]).toContain('::error title=Affected unit tests::');
        expect(errorAnnotations[0]).toContain(
            'Fail closed: the execution step runs no unit tests and launches no full suite.'
        );
    });

    it('renders partial summaries and annotations with selected count and shard count', async () => {
        const uncovered = 'src/modules/Sample/models/partial-uncovered.ts';
        const { content: partialContent } = await planFor([change(SOURCE), change(uncovered)], {
            unitSpecs: [SPEC_A, SPEC_B],
            selectedByPath: { [SOURCE]: [SPEC_A, SPEC_B] },
            combined: [SPEC_A, SPEC_B],
        });
        const partial = sealAffectedUnitPlan(partialContent);
        expect(partial.outcome).toBe('partial');
        expect(partial.selectedCount).toBe(2);
        expect(partial.affectedCount).toBe(2);
        expect(partial.shards).toHaveLength(1);
        const summary = renderAffectedUnitStepSummary(partial);
        expect(summary).toContain('- **Complete affected set:** 2 v1 unit specs');
        expect(summary).toContain('- **Shards:** 1');
        expect(summary).toContain('**PARTIAL selection:**');
        expect(summary).toContain('across 1 shard(s)');
        expect(summary).toContain('Nightly retains completeness.');
        expect(summary).toContain('A selected failure still fails `validation-gate`/Gate');
        const annotations = renderAffectedUnitAnnotations(partial);
        expect(annotations).toHaveLength(1);
        expect(annotations[0]).toContain(
            '::notice title=Affected unit tests::PARTIAL: selected 2 of 2 selectable affected v1 unit specs across 1 shard(s)'
        );
        expect(annotations[0]).toContain('Nightly owns the complete unit suite');
        expect(annotations[0]).toContain('Selected failures fail the Gate.');
        expect(annotations[0]).toContain('no-covering-spec');
    });

    it('renders an affected selection without claiming the full suite or coverage', async () => {
        const { content: affectedContent } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A, SPEC_B],
            selectedByPath: { [SOURCE]: [SPEC_A, SPEC_B] },
            combined: [SPEC_A, SPEC_B],
        });
        const affected = sealAffectedUnitPlan(affectedContent);
        expect(affected.outcome).toBe('affected');
        const summary = renderAffectedUnitStepSummary(affected);
        expect(summary).toContain('- **Shards:** 1');
        expect(summary).toContain(
            '**Affected selection:** the execution step runs only the selected specs. A passing run makes no full-suite or coverage claim; Nightly owns the complete unit suite.'
        );
        expect(summary).not.toContain('PARTIAL');
        const annotations = renderAffectedUnitAnnotations(affected);
        expect(annotations).toHaveLength(1);
        expect(annotations[0]).toContain('across 1 shard(s)');
        expect(annotations[0]).toContain(
            'This selected run makes no full-suite or coverage claim; Nightly owns the complete unit suite.'
        );
    });

    it('renders affectedCount, shardCount and shards outputs and blanks unknown counts', async () => {
        const { content: affectedContent } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A, SPEC_B],
            selectedByPath: { [SOURCE]: [SPEC_A, SPEC_B] },
            combined: [SPEC_A, SPEC_B],
        });
        const affected = sealAffectedUnitPlan(affectedContent);
        expect(affected.affectedCount).toBe(2);
        expect(renderAffectedUnitOutputs(affected)).toBe(
            'outcome=affected\nselectedCount=2\naffectedCount=2\ntotalUnitSpecs=2\nskippedCount=0\nshardCount=1\nshards=[1]\nisolatedShards=[]\n'
        );

        const { content: fullContent } = await planFor([change('scripts/prAffectedUnitRules.ts')], {
            unitSpecs: [SPEC_A],
        });
        const full = sealAffectedUnitPlan(fullContent);
        expect(full.affectedCount).toBeNull();
        expect(renderAffectedUnitOutputs(full)).toBe(
            'outcome=full\nselectedCount=0\naffectedCount=\ntotalUnitSpecs=1\nskippedCount=1\nshardCount=0\nshards=[]\nisolatedShards=[]\n'
        );

        const { content: notApplicableContent } = await planFor([change('src/modules/Sample/models/uncovered.ts')], {
            unitSpecs: [SPEC_A],
            combined: [],
        });
        const notApplicable = sealAffectedUnitPlan(notApplicableContent);
        expect(notApplicable.affectedCount).toBe(0);
        expect(renderAffectedUnitOutputs(notApplicable)).toBe(
            'outcome=not-applicable\nselectedCount=0\naffectedCount=0\ntotalUnitSpecs=1\nskippedCount=1\nshardCount=0\nshards=[]\nisolatedShards=[]\n'
        );

        const { content: errorContent } = await planFor([change(SOURCE)], {
            unitSpecs: [SPEC_A],
            failSelection: true,
        });
        const selectionError = sealAffectedUnitPlan(errorContent);
        expect(selectionError.outcome).toBe('error');
        expect(renderAffectedUnitOutputs(selectionError)).toBe(
            'outcome=error\nselectedCount=0\naffectedCount=\ntotalUnitSpecs=1\nskippedCount=1\nshardCount=0\nshards=[]\nisolatedShards=[]\n'
        );
    });
});

describe('affected unit shard partitioning', () => {
    it('pins the approved shard thresholds', () => {
        expect(BASE_UNIT_SPEC_COST_MS).toBe(1_800);
        expect(MAX_AFFECTED_UNIT_SHARDS).toBe(8);
        expect(SINGLE_SHARD_MAX_SPECS).toBe(120);
        expect(TARGET_AFFECTED_UNIT_SHARD_MS).toBe(216_000);
    });

    it('returns empty for no specs and 1 shard for 1 or up to 120 unmeasured specs', () => {
        expect(partitionAffectedUnitShards([])).toEqual([]);
        expect(partitionAffectedUnitShards([SPEC_A])).toEqual([
            { index: 1, specs: [SPEC_A], estimatedMs: BASE_UNIT_SPEC_COST_MS },
        ]);
        const hundredTwenty = Array.from(
            { length: 120 },
            (_, index) => `src/shard/__tests__/s${String(index).padStart(3, '0')}.spec.ts`
        );
        expect(partitionAffectedUnitShards(hundredTwenty)).toHaveLength(1);
        const hundredTwentyOne = [...hundredTwenty, 'src/shard/__tests__/s120.spec.ts'];
        const twoShards = partitionAffectedUnitShards(hundredTwentyOne);
        expect(twoShards).toHaveLength(2);
        expect(twoShards.map((shard) => shard.specs.length)).toEqual([61, 60]);
    });

    it('balances measured and unmeasured specs deterministically across shards', () => {
        const expensive = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
        const shards = partitionAffectedUnitShards([SPEC_B, expensive, SPEC_A, SPEC_B]);
        expect(shards).toEqual([
            { index: 1, specs: [expensive], estimatedMs: 1_236_000 },
            { index: 2, specs: [SPEC_A, SPEC_B], estimatedMs: 2 * BASE_UNIT_SPEC_COST_MS },
        ]);
        expect(estimateAffectedUnitCostMs([expensive, SPEC_A, SPEC_B])).toBe(1_236_000 + 2 * BASE_UNIT_SPEC_COST_MS);
        expect(partitionAffectedUnitShards([SPEC_B, expensive, SPEC_A])).toEqual(shards);
    });

    it('guards invalid measured durations and rounds positive finite durations up', () => {
        const originalGet = prUnitTestDurationsMs.get.bind(prUnitTestDurationsMs);
        const spy = vi.spyOn(prUnitTestDurationsMs, 'get').mockImplementation((path) => {
            if (path === 'src/zero.spec.ts') {
                return 0;
            }
            if (path === 'src/negative.spec.ts') {
                return -50;
            }
            if (path === 'src/nan.spec.ts') {
                return Number.NaN;
            }
            if (path === 'src/fractional.spec.ts') {
                return 1_234.2;
            }
            return originalGet(path);
        });
        try {
            expect(estimateAffectedUnitSpecCostMs('src/zero.spec.ts')).toBe(BASE_UNIT_SPEC_COST_MS);
            expect(estimateAffectedUnitSpecCostMs('src/negative.spec.ts')).toBe(BASE_UNIT_SPEC_COST_MS);
            expect(estimateAffectedUnitSpecCostMs('src/nan.spec.ts')).toBe(BASE_UNIT_SPEC_COST_MS);
            expect(estimateAffectedUnitSpecCostMs('src/fractional.spec.ts')).toBe(1_235);
        } finally {
            spy.mockRestore();
        }
    });

    it('isolates 2 oversized specs and packs 150 regular specs into the remaining shards', () => {
        const oversizedA = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
        const oversizedB = 'scripts/__tests__/oxlintPluginMigration.spec.ts';
        const regular = Array.from(
            { length: 150 },
            (_, index) => `src/mixed/__tests__/reg${String(index).padStart(3, '0')}.spec.ts`
        );
        const shards = partitionAffectedUnitShards([oversizedA, oversizedB, ...regular]);
        expect(shards).toHaveLength(4);
        expect(shards[0]).toEqual({ index: 1, specs: [oversizedA], estimatedMs: 1_236_000 });
        expect(shards[1]).toEqual({ index: 2, specs: [oversizedB], estimatedMs: 472_000 });
        expect(shards[2]?.specs).toHaveLength(75);
        expect(shards[3]?.specs).toHaveLength(75);
        expect(shards.flatMap((shard) => shard.specs).sort()).toEqual([oversizedA, oversizedB, ...regular].sort());
    });

    it('gives slow scripts specs (>= 60s) dedicated shards when paired with regular specs', () => {
        expect(DEDICATED_AFFECTED_UNIT_SHARD_MS).toBe(60_000);
        const slowBarrel = 'scripts/__tests__/checkBarrelMockCoverage.spec.ts';
        const slowOxlint = 'scripts/__tests__/oxlintPluginMigration.spec.ts';
        const regular = [SPEC_A, SPEC_B, SPEC_OTHER];
        const shards = partitionAffectedUnitShards([slowBarrel, slowOxlint, ...regular]);
        expect(shards).toEqual([
            { index: 1, specs: [slowOxlint], estimatedMs: 472_000 },
            { index: 2, specs: [slowBarrel], estimatedMs: 70_000 },
            { index: 3, specs: [...regular].sort(), estimatedMs: 3 * BASE_UNIT_SPEC_COST_MS },
        ]);
    });

    it('groups isolated guard specs into their own dedicated shard and emits isolatedShards output', () => {
        const guardA = ISOLATED_ACCOUNT_UNIT_SPECS[0];
        const guardB = ISOLATED_ACCOUNT_UNIT_SPECS[1];
        const slowBarrel = 'scripts/__tests__/checkBarrelMockCoverage.spec.ts';
        const shards = partitionAffectedUnitShards([guardB, SPEC_A, slowBarrel, guardA, SPEC_B]);
        expect(shards).toEqual([
            { index: 1, specs: [slowBarrel], estimatedMs: 70_000 },
            { index: 2, specs: [SPEC_A, SPEC_B], estimatedMs: 2 * BASE_UNIT_SPEC_COST_MS },
            {
                index: 3,
                specs: [guardA, guardB].sort(),
                estimatedMs: estimateAffectedUnitCostMs([guardA, guardB]),
            },
        ]);
        const [firstShard, secondShard, thirdShard] = shards;
        if (firstShard === undefined || secondShard === undefined || thirdShard === undefined) {
            throw new Error('expected 3 shards');
        }
        expect(shardNeedsIsolatedAccount(firstShard)).toBe(false);
        expect(shardNeedsIsolatedAccount(secondShard)).toBe(false);
        expect(shardNeedsIsolatedAccount(thirdShard)).toBe(true);
        expect(isolatedShardIndices(shards)).toEqual([3]);

        const sealed = sealAffectedUnitPlan(
            makePlanContent('affected', [], [guardB, SPEC_A, slowBarrel, guardA, SPEC_B], IDENTITY, 5, ENGINES)
        );
        expect(renderAffectedUnitOutputs(sealed)).toContain('isolatedShards=[3]\n');
    });

    function withMeasuredDurations<T>(durations: Readonly<Record<string, number>>, run: () => T): T {
        const overrides = new Map<string, number>(Object.entries(durations));
        const originalGet = prUnitTestDurationsMs.get.bind(prUnitTestDurationsMs);
        const spy = vi.spyOn(prUnitTestDurationsMs, 'get').mockImplementation((path) => {
            const override = overrides.get(path);
            return override !== undefined ? override : originalGet(path);
        });
        try {
            return run();
        } finally {
            spy.mockRestore();
        }
    }

    function syntheticRegularSpecs(count: number): string[] {
        return Array.from(
            { length: count },
            (_, index) => `src/synthetic/__tests__/reg${String(index).padStart(4, '0')}.spec.ts`
        );
    }

    it('balances 4 oversized specs across all 8 shards on a 2,263-spec run when no spec dominates the average', () => {
        const oversizedA = 'src/synthetic/__tests__/oversizedA.spec.ts';
        const oversizedB = 'src/synthetic/__tests__/oversizedB.spec.ts';
        const oversizedC = 'src/synthetic/__tests__/oversizedC.spec.ts';
        const oversizedD = 'src/synthetic/__tests__/oversizedD.spec.ts';
        const regular = syntheticRegularSpecs(2_259);
        const allSpecs = [oversizedA, oversizedB, oversizedC, oversizedD, ...regular];

        withMeasuredDurations(
            {
                [oversizedA]: 350_000,
                [oversizedB]: 192_000,
                [oversizedC]: 89_000,
                [oversizedD]: 70_000,
            },
            () => {
                const shards = partitionAffectedUnitShards(allSpecs);
                expect(shards).toHaveLength(8);
                expect(shards.map((shard) => shard.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
                expect(shards.flatMap((shard) => shard.specs).sort()).toEqual([...allSpecs].sort());

                for (const shard of shards) {
                    expect(shard.specs.length).toBeGreaterThanOrEqual(130);
                    expect(shard.specs.length).toBeLessThanOrEqual(340);
                }

                const costs = shards.map((shard) => shard.estimatedMs);
                expect(Math.max(...costs) - Math.min(...costs)).toBeLessThanOrEqual(BASE_UNIT_SPEC_COST_MS);
                const totalEstimatedMs = costs.reduce((sum, cost) => sum + cost, 0);
                expect(totalEstimatedMs).toBe(estimateAffectedUnitCostMs(allSpecs));
                expect(partitionAffectedUnitShards([...allSpecs].reverse())).toEqual(shards);
            }
        );
    });

    it('packs regular specs into all remaining shards when one oversized spec exceeds the 8-shard average', () => {
        const dominant = 'src/synthetic/__tests__/dominant.spec.ts';
        const oversizedB = 'src/synthetic/__tests__/oversizedB.spec.ts';
        const oversizedC = 'src/synthetic/__tests__/oversizedC.spec.ts';
        const oversizedD = 'src/synthetic/__tests__/oversizedD.spec.ts';
        const regular = syntheticRegularSpecs(2_259);
        const allSpecs = [dominant, oversizedB, oversizedC, oversizedD, ...regular];

        withMeasuredDurations(
            {
                [dominant]: 1_236_000,
                [oversizedB]: 350_000,
                [oversizedC]: 192_000,
                [oversizedD]: 89_000,
            },
            () => {
                const shards = partitionAffectedUnitShards(allSpecs);
                expect(shards).toHaveLength(8);
                expect(shards.map((shard) => shard.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
                expect(shards.flatMap((shard) => shard.specs).sort()).toEqual([...allSpecs].sort());
                expect(shards[0]).toEqual({ index: 1, specs: [dominant], estimatedMs: 1_236_000 });

                const remaining = shards.slice(1);
                for (const shard of remaining) {
                    expect(shard.specs.length).toBeGreaterThanOrEqual(170);
                    expect(shard.specs.length).toBeLessThanOrEqual(380);
                }
                const remainingCosts = remaining.map((shard) => shard.estimatedMs);
                expect(Math.max(...remainingCosts) - Math.min(...remainingCosts)).toBeLessThanOrEqual(
                    BASE_UNIT_SPEC_COST_MS
                );
            }
        );
    });

    it('keeps isolated guard specs strictly in their own shard while balancing all 7 non-isolated shards on a broad run', () => {
        const oversizedA = 'src/synthetic/__tests__/oversizedA.spec.ts';
        const oversizedB = 'src/synthetic/__tests__/oversizedB.spec.ts';
        const oversizedC = 'src/synthetic/__tests__/oversizedC.spec.ts';
        const oversizedD = 'src/synthetic/__tests__/oversizedD.spec.ts';
        const regular = syntheticRegularSpecs(2_259);
        const guardA = ISOLATED_ACCOUNT_UNIT_SPECS[0];
        const guardB = ISOLATED_ACCOUNT_UNIT_SPECS[1];
        const allSpecs = [oversizedA, oversizedB, oversizedC, oversizedD, ...regular, guardA, guardB];

        withMeasuredDurations(
            {
                [oversizedA]: 350_000,
                [oversizedB]: 192_000,
                [oversizedC]: 89_000,
                [oversizedD]: 70_000,
            },
            () => {
                const shards = partitionAffectedUnitShards(allSpecs);
                expect(shards).toHaveLength(8);
                expect(isolatedShardIndices(shards)).toEqual([8]);

                const nonIsolated = shards.slice(0, 7);
                for (const shard of nonIsolated) {
                    expect(shardNeedsIsolatedAccount(shard)).toBe(false);
                    expect(shard.specs.length).toBeGreaterThanOrEqual(175);
                    expect(shard.specs.length).toBeLessThanOrEqual(385);
                }
                const nonIsolatedCosts = nonIsolated.map((shard) => shard.estimatedMs);
                expect(Math.max(...nonIsolatedCosts) - Math.min(...nonIsolatedCosts)).toBeLessThanOrEqual(
                    BASE_UNIT_SPEC_COST_MS
                );

                const isolatedShard = shards[7];
                expect(isolatedShard?.specs).toEqual([guardA, guardB].sort());
            }
        );
    });

    it('keeps a single 60s oversized spec alone when regular specs total less than 60s', () => {
        const boundarySlow = 'src/synthetic/__tests__/boundarySlow.spec.ts';
        const regular = syntheticRegularSpecs(30);

        withMeasuredDurations({ [boundarySlow]: DEDICATED_AFFECTED_UNIT_SHARD_MS }, () => {
            const shards = partitionAffectedUnitShards([boundarySlow, ...regular]);
            expect(shards).toHaveLength(2);
            expect(shards[0]).toEqual({
                index: 1,
                specs: [boundarySlow],
                estimatedMs: DEDICATED_AFFECTED_UNIT_SHARD_MS,
            });
            expect(shards[1]).toEqual({
                index: 2,
                specs: [...regular].sort(),
                estimatedMs: 30 * BASE_UNIT_SPEC_COST_MS,
            });
        });
    });

    it('handles isolated-only and oversized-only inputs without empty shards', () => {
        const guardA = ISOLATED_ACCOUNT_UNIT_SPECS[0];
        const guardB = ISOLATED_ACCOUNT_UNIT_SPECS[1];
        const isolatedOnly = partitionAffectedUnitShards([guardB, guardA]);
        expect(isolatedOnly).toEqual([
            {
                index: 1,
                specs: [guardA, guardB].sort(),
                estimatedMs: estimateAffectedUnitCostMs([guardA, guardB]),
            },
        ]);
        expect(isolatedShardIndices(isolatedOnly)).toEqual([1]);

        const slowLow = 'src/synthetic/__tests__/slowLow.spec.ts';
        const slowHigh = 'src/synthetic/__tests__/slowHigh.spec.ts';
        withMeasuredDurations({ [slowLow]: 70_000, [slowHigh]: 120_000 }, () => {
            const oversizedOnly = partitionAffectedUnitShards([slowLow, slowHigh]);
            expect(oversizedOnly).toEqual([
                { index: 1, specs: [slowHigh], estimatedMs: 120_000 },
                { index: 2, specs: [slowLow], estimatedMs: 70_000 },
            ]);
        });
    });
});

describe('affected unit path triggers', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const allTriggerSpecs = AFFECTED_UNIT_PATH_TRIGGERS.map((trigger) => trigger.spec);

    it('references only existing specs in the repo that satisfy isV1UnitSpecPath', () => {
        expect(AFFECTED_UNIT_PATH_TRIGGERS).toHaveLength(5);
        for (const trigger of AFFECTED_UNIT_PATH_TRIGGERS) {
            expect(existsSync(resolve(repoRoot, trigger.spec)), trigger.spec).toBe(true);
            expect(isV1UnitSpecPath(trigger.spec), trigger.spec).toBe(true);
        }
    });

    const expectedTriggerCases: readonly { spec: string; triggerPaths: readonly string[] }[] = [
        {
            spec: 'scripts/__tests__/checkReleaseInventory.spec.ts',
            triggerPaths: [
                'release/open-source-inventory.json',
                'public/legal/THIRD-PARTY-NOTICES.md',
                'public/wasm/manifest.json',
                'build/icons/icon.icns',
                'public/icon.png',
                'public/icon-transparent.png',
                'public/icon-192.png',
                'public/favicon.ico',
                'sourdaw.png',
            ],
        },
        {
            spec: 'scripts/__tests__/e2eRuntimeModuleImports.spec.ts',
            triggerPaths: ['tests/e2e/sample.spec.ts'],
        },
        {
            spec: 'scripts/__tests__/e2eSharedTestFixture.spec.ts',
            triggerPaths: ['tests/e2e/sample.spec.ts'],
        },
        {
            spec: 'scripts/__tests__/e2eDevServerOnlySpecs.spec.ts',
            triggerPaths: ['tests/e2e/sample.spec.ts'],
        },
        {
            spec: 'scripts/__tests__/e2eLaunchOverlayBound.spec.ts',
            triggerPaths: ['tests/e2e/sample.spec.ts'],
        },
    ];

    it('covers every AFFECTED_UNIT_PATH_TRIGGERS entry in the hardcoded trigger matrix', () => {
        expect(expectedTriggerCases.map((entry) => entry.spec).sort()).toEqual(
            AFFECTED_UNIT_PATH_TRIGGERS.map((trigger) => trigger.spec).sort()
        );
    });

    it.each(expectedTriggerCases)(
        'selects $spec for its concrete trigger paths and ignores unrelated paths',
        async ({ spec, triggerPaths }) => {
            for (const triggerPath of triggerPaths) {
                expect(matchAffectedUnitPathTriggers(triggerPath).map((entry) => entry.spec)).toContain(spec);
                const { content } = await planFor([change(triggerPath)], {
                    unitSpecs: [spec, SPEC_A],
                    selectedByPath: { [triggerPath]: [SPEC_A] },
                    combined: [SPEC_A],
                });
                expect(content.selectedSpecs, triggerPath).toContain(spec);
                expect(content.reasons, triggerPath).toContainEqual({
                    code: 'path-trigger',
                    path: triggerPath,
                    detail: spec,
                });
            }

            const unrelatedPath = 'electron/unrelated.ts';
            expect(matchAffectedUnitPathTriggers(unrelatedPath)).toEqual([]);
            const { content: unrelatedPlan } = await planFor([change(unrelatedPath)], {
                unitSpecs: [spec, SPEC_A],
                combined: [],
            });
            expect(unrelatedPlan.outcome).toBe('not-applicable');
            expect(unrelatedPlan.selectedSpecs).toEqual([]);
        }
    );

    it('does not trigger removed src/ repository scanners and leaves an uncovered src/ source not-applicable', async () => {
        const uncoveredSource = 'src/modules/Sample/models/uncovered.ts';
        expect(matchAffectedUnitPathTriggers(uncoveredSource)).toEqual([]);
        const { content } = await planFor([change(uncoveredSource)], {
            unitSpecs: [
                'scripts/__tests__/checkBarrelMockCoverage.spec.ts',
                'scripts/__tests__/savedProjectStatePaths.spec.ts',
                ...allTriggerSpecs,
                SPEC_A,
            ],
            combined: [],
        });
        expect(content.outcome).toBe('not-applicable');
        expect(content.selectedSpecs).toEqual([]);
        expect(content.reasons).toEqual([{ code: 'no-covering-spec', path: uncoveredSource }]);
    });

    it('keeps an uncovered src/ source partial even when path triggers match', async () => {
        const uncoveredSource = 'src/modules/Sample/models/uncovered.ts';
        const matchedSpec = 'scripts/__tests__/checkReleaseInventory.spec.ts';
        const triggerSpy = vi.spyOn(pathTriggers, 'matchAffectedUnitPathTriggers').mockImplementation((path) => {
            if (path === uncoveredSource) {
                return [{ spec: matchedSpec, prefixes: ['src/'], reason: 'test fixture trigger' }];
            }
            return [];
        });
        try {
            const { content } = await planFor([change(uncoveredSource)], {
                unitSpecs: [...allTriggerSpecs, SPEC_A],
                combined: [],
            });
            expect(content.outcome).toBe('partial');
            expect(content.selectedSpecs).toEqual([matchedSpec]);
            expect(content.reasons).toContainEqual({ code: 'no-covering-spec', path: uncoveredSource });
            expect(content.reasons).toContainEqual({
                code: 'path-trigger',
                path: uncoveredSource,
                detail: matchedSpec,
            });
        } finally {
            triggerSpy.mockRestore();
        }
    });

    it('selects all four E2E census specs for tests/e2e/ changes without coverage gaps', async () => {
        const e2eSpecs = [
            'scripts/__tests__/e2eRuntimeModuleImports.spec.ts',
            'scripts/__tests__/e2eSharedTestFixture.spec.ts',
            'scripts/__tests__/e2eDevServerOnlySpecs.spec.ts',
            'scripts/__tests__/e2eLaunchOverlayBound.spec.ts',
        ].sort();
        for (const e2ePath of ['tests/e2e/smoke.spec.ts', 'tests/e2e/helpers/fixture.ts']) {
            const { content } = await planFor([change(e2ePath)], {
                unitSpecs: [...allTriggerSpecs, SPEC_A],
                combined: [],
            });
            expect(content.outcome, e2ePath).toBe('affected');
            expect(content.selectedSpecs, e2ePath).toEqual(e2eSpecs);
            expect(content.reasons, e2ePath).not.toContainEqual(expect.objectContaining({ code: 'outside-v1-scope' }));
            expect(content.reasons, e2ePath).not.toContainEqual(expect.objectContaining({ code: 'no-covering-spec' }));
            for (const spec of e2eSpecs) {
                expect(content.reasons, e2ePath).toContainEqual({ code: 'path-trigger', path: e2ePath, detail: spec });
            }
        }
    });

    it('selects checkReleaseInventory.spec.ts for release/ changes as affected without no-covering-spec', async () => {
        const releaseInventorySpec = 'scripts/__tests__/checkReleaseInventory.spec.ts';
        const releasePath = 'release/open-source-inventory.json';
        const { content, calls } = await planFor([change(releasePath)], {
            unitSpecs: [...allTriggerSpecs, SPEC_A],
            combined: [],
        });
        expect(content.outcome).toBe('affected');
        expect(content.selectedSpecs).toEqual([releaseInventorySpec]);
        expect(content.reasons).toEqual([{ code: 'path-trigger', path: releasePath, detail: releaseInventorySpec }]);
        expect(calls.affected).toEqual([[releasePath]]);
    });
});

describe('affected unit plan content', () => {
    it('retains selected specs and shards only for affected and partial and requires an honest affectedCount', () => {
        const affected = makePlanContent('affected', [], [SPEC_B, SPEC_A, SPEC_A], IDENTITY, 3, ENGINES);
        expect(affected.version).toBe(3);
        expect(affected.selectedSpecs).toEqual([SPEC_A, SPEC_B]);
        expect(affected.selectedCount).toBe(2);
        expect(affected.affectedCount).toBe(2);
        expect(affected.skippedCount).toBe(1);
        expect(affected.shards).toEqual([
            { index: 1, specs: [SPEC_A, SPEC_B], estimatedMs: 2 * BASE_UNIT_SPEC_COST_MS },
        ]);
        expect(makePlanContent('affected', [], [SPEC_A, SPEC_B], IDENTITY, 3, ENGINES, 2).affectedCount).toBe(2);
        expect(() => makePlanContent('affected', [], [SPEC_A, SPEC_B], IDENTITY, 3, ENGINES, 1)).toThrow(
            'affected requires affectedCount 2, received 1'
        );

        expect(() => makePlanContent('partial', [], [SPEC_A], IDENTITY, 3, ENGINES)).toThrow(
            'partial requires the complete affected count'
        );
        expect(() => makePlanContent('partial', [], [SPEC_A], IDENTITY, 3, ENGINES, null)).toThrow(
            'partial requires the complete affected count'
        );
        const partial = makePlanContent('partial', [], [SPEC_A], IDENTITY, 3, ENGINES, 2);
        expect(partial.selectedSpecs).toEqual([SPEC_A]);
        expect(partial.affectedCount).toBe(2);
        expect(partial.shards).toEqual([{ index: 1, specs: [SPEC_A], estimatedMs: BASE_UNIT_SPEC_COST_MS }]);
        expect(() => makePlanContent('partial', [], [SPEC_A, SPEC_B], IDENTITY, 3, ENGINES, 1)).toThrow(
            'partial requires affectedCount at least selectedCount 2, received 1'
        );

        const notApplicable = makePlanContent('not-applicable', [], [SPEC_A], IDENTITY, 3, ENGINES);
        expect(notApplicable.selectedSpecs).toEqual([]);
        expect(notApplicable.shards).toEqual([]);
        expect(notApplicable.affectedCount).toBe(0);
        expect(makePlanContent('not-applicable', [], [SPEC_A], IDENTITY, 3, ENGINES, null).affectedCount).toBeNull();
        expect(makePlanContent('not-applicable', [], [SPEC_A], IDENTITY, 3, ENGINES, 0).affectedCount).toBe(0);
        expect(() => makePlanContent('not-applicable', [], [SPEC_A], IDENTITY, 3, ENGINES, 1)).toThrow(
            'not-applicable requires affectedCount null or 0, received 1'
        );

        expect(() => makePlanContent('full', [], [SPEC_A], IDENTITY, 3, ENGINES, 2)).toThrow(
            'full requires affectedCount null, received 2'
        );
        const full = makePlanContent('full', [], [SPEC_A], IDENTITY, 3, ENGINES);
        expect(full.selectedSpecs).toEqual([]);
        expect(full.shards).toEqual([]);
        expect(full.affectedCount).toBeNull();

        const error = makePlanContent('error', [], [SPEC_A], IDENTITY, 3, ENGINES);
        expect(error.selectedSpecs).toEqual([]);
        expect(error.shards).toEqual([]);
        expect(error.affectedCount).toBeNull();
        expect(makePlanContent('error', [], [], IDENTITY, 3, ENGINES, 2).affectedCount).toBe(2);
    });

    it('seals a partial plan with existing-runner-excluded and selected v1 spec with a matching digest', () => {
        const content = makePlanContent(
            'partial',
            [
                { code: 'changed-spec-selected', path: SPEC_A },
                { code: 'existing-runner-excluded', path: EXCLUDED_SPEC },
            ],
            [SPEC_A],
            IDENTITY,
            2,
            ENGINES,
            1
        );
        const sealed = sealAffectedUnitPlan(content);
        expect(sealed.outcome).toBe('partial');
        expect(sealed.selectedCount).toBe(1);
        expect(sealed.affectedCount).toBe(1);
        expect(sealed.digest).toBe(manifestDigest(content));
        expect(sealed.reasons).toEqual([
            { code: 'existing-runner-excluded', path: EXCLUDED_SPEC },
            { code: 'changed-spec-selected', path: SPEC_A },
        ]);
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

    it('short-circuits a guaranteed-full plan without opening Vitest', async () => {
        const { root, head } = temporaryGitRoot();
        writeScopeManifest(
            root,
            validScopeManifest({
                checkout: head,
                changes: [{ path: 'scripts/prAffectedUnitRules.ts', status: 'M' }],
            })
        );

        const run = await planAffectedUnits(root, { BASE_SHA: BASE, HEAD_SHA: HEAD, GITHUB_SHA: head });

        expect(run.exitCode).toBe(0);
        expect(run.manifest.outcome).toBe('full');
        expect(run.manifest.reasons).toEqual([
            { code: 'selector-self-change', path: 'scripts/prAffectedUnitRules.ts' },
        ]);
        expect(run.manifest.totalUnitSpecs).toBeNull();
        expect(run.manifest.affectedCount).toBeNull();
        expect(run.manifest.selectedSpecs).toEqual([]);
        expect(run.manifest.reasons).not.toContainEqual(expect.objectContaining({ code: 'graph-open-failed' }));
        expect(run.manifest.reasons).not.toContainEqual(expect.objectContaining({ code: 'graph-selection-failed' }));
    });

    it('short-circuits a guaranteed-full plan with an excluded spec without opening Vitest', async () => {
        const { root, head } = temporaryGitRoot();
        writeScopeManifest(
            root,
            validScopeManifest({
                checkout: head,
                changes: [change(EXCLUDED_SPEC), change('scripts/prAffectedUnitRules.ts')],
            })
        );

        const run = await planAffectedUnits(root, { BASE_SHA: BASE, HEAD_SHA: HEAD, GITHUB_SHA: head });

        expect(run.exitCode).toBe(0);
        expect(run.manifest.outcome).toBe('full');
        expect(run.manifest.totalUnitSpecs).toBeNull();
        expect(run.manifest.affectedCount).toBeNull();
        expect(run.manifest.selectedSpecs).toEqual([]);
        expect(run.manifest.reasons).toEqual([
            { code: 'selector-self-change', path: 'scripts/prAffectedUnitRules.ts' },
            { code: 'existing-runner-excluded', path: EXCLUDED_SPEC },
        ]);
    });

    it('routes a resolved outside-v1 Vite config dependency to full through the planner entry point', async () => {
        const { root, head } = temporaryGitRoot();
        mkdirSync(join(root, 'scripts'), { recursive: true });
        writeFileSync(join(root, 'scripts/releaseProof.ts'), 'export const releaseProofMarker = 1;\n');
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(
            join(root, 'src/sample.spec.ts'),
            "it('collects the v1 unit population', () => { expect(1).toBe(1); });\n"
        );
        writeFileSync(
            join(root, 'vite.config.mjs'),
            [
                "import { releaseProofMarker } from './scripts/releaseProof.ts';",
                'export default {',
                '    test: {',
                '        globals: releaseProofMarker === 1,',
                "        environment: 'node',",
                "        include: ['src/**/*.spec.ts'],",
                '        watch: false,',
                '    },',
                '};',
                '',
            ].join('\n')
        );
        writeScopeManifest(
            root,
            validScopeManifest({
                checkout: head,
                changes: [{ path: 'scripts/releaseProof.ts', status: 'M' }],
            })
        );

        const run = await planAffectedUnits(root, { BASE_SHA: BASE, HEAD_SHA: HEAD, GITHUB_SHA: head });

        expect(run.exitCode).toBe(0);
        expect(run.manifest.outcome).toBe('full');
        expect(run.manifest.reasons).toEqual([
            {
                code: 'global-config-input',
                path: 'scripts/releaseProof.ts',
                detail: 'resolved Vite config dependency',
            },
        ]);
        expect(run.manifest.totalUnitSpecs).toBe(1);
        expect(run.manifest.selectedSpecs).toEqual([]);
        expect(run.manifest.affectedCount).toBeNull();
        expect(run.manifest.reasons).not.toContainEqual(expect.objectContaining({ code: 'graph-open-failed' }));
        expect(run.manifest.reasons).not.toContainEqual(expect.objectContaining({ code: 'graph-selection-failed' }));
    }, 30_000);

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
        expect(readFileSync(output, 'utf8')).toBe(
            'outcome=error\nselectedCount=0\naffectedCount=\ntotalUnitSpecs=\nskippedCount=\nshardCount=0\nshards=[]\nisolatedShards=[]\n'
        );
        expect(readFileSync(summary, 'utf8')).toContain('required execution');
        expect(result.stdout).toContain('::error title=Affected unit tests::');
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
        expect(plan.affectedCount).toBe(0);
        expect(plan.totalUnitSpecs).toBe(0);
        expect(plan.skippedCount).toBe(0);
        expect(plan.reasons).toContainEqual(expect.objectContaining({ code: 'outside-v1-scope', path: 'README.md' }));
        const { digest, ...content } = plan;
        expect(manifestDigest(content)).toBe(digest);
        expect(readFileSync(output, 'utf8')).toBe(
            'outcome=not-applicable\nselectedCount=0\naffectedCount=0\ntotalUnitSpecs=0\nskippedCount=0\nshardCount=0\nshards=[]\nisolatedShards=[]\n'
        );
        const summaryText = readFileSync(summary, 'utf8');
        expect(summaryText).toContain('required execution');
        expect(summaryText).toContain('not-applicable');
        expect(summaryText).not.toContain('No v1 `src/**` unit input changed');
        expect(result.stdout).toContain(
            '::notice title=Affected unit tests::No v1 unit coverage was selected (outside-v1-scope README.md); not-applicable.'
        );
    }, 30_000);
});
