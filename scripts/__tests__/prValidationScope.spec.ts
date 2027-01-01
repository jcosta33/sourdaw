import { execFileSync, spawnSync } from 'node:child_process';
import {
    appendFileSync,
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { manifestDigest } from '../prManifestDigest';
import { parseChangedPaths, selectValidationPlan } from '../prValidationScope';

// Synchronous Git fixture and planner child-process work can exceed Vitest's 5000 ms default on shared CI runners.
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;
const IMMUTABLE_PACKAGE_ROUTES_TIMEOUT_MS = 60_000;

// Pull requests run no end-to-end test, so the planner only chooses a validation profile and
// lint plan. No path selects a browser suite, whatever it touches.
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
    'reviewDossierPublication',
    'reviewDossierReassessed',
    'reviewDossierViews',
    'reviewPublicationBinding',
    'reviewApprovalAuthorization',
    'reviewAfterApproval',
    'healthGateProvenance',
    'deliverGithubRest',
    'reviewPublicationShellPort',
    'reviewPublicationRecoveryDocument',
    'reviewPublicationEscalation',
    'reviewPublicationLegacyIncidents',
    'reviewPublicationReceiptAdoption',
    'reviewPublicationRecoveryReceipt',
    'reviewPublicationRemoteInspection',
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

const REVIEW_GUIDANCE_PATHS = ['.agents/skills/review-stances/correctness.md', 'scripts/prepareReview.ts'];
const REVIEW_DELIVERY_PATHS = [
    'scripts/__tests__/agentDeliveryScripts.spec.ts',
    'scripts/__tests__/prepareReview.spec.ts',
    'scripts/reviewRiskPolicy.ts',
    'scripts/savedProjectStatePaths.ts',
    'scripts/trustedGithubWriteBootstrap.ts',
];
const REVIEW_REPAIR_TOOLING = [
    'scripts/reviewRepair.ts',
    'scripts/__tests__/reviewRepair.spec.ts',
    'scripts/reconstructReviewRounds.ts',
    'scripts/__tests__/reconstructReviewRounds.spec.ts',
];
const NEW_REVIEW_TOOLING_PATHS = [
    'scripts/__tests__/agentDeliveryScripts.spec.ts',
    'scripts/reviewRiskPolicy.ts',
    'scripts/savedProjectStatePaths.ts',
    'scripts/trustedGithubWriteBootstrap.ts',
    'scripts/trusted-github/command-closures.json',
    'scripts/trusted-github/command-closures.ts',
    'scripts/trusted-github/gate-workflow.ts',
    'scripts/trusted-github/import-scan.ts',
    'scripts/trusted-github/runtime.ts',
    'scripts/trusted-github/snapshot-runner.ts',
    'scripts/trusted-github/source-graph.ts',
    'scripts/trusted-github/source-lexer.ts',
];
const PR_5158_SCOPE_PATHS = [
    '.agents/skills/review-stances/security-and-platform.md',
    '.agents/skills/review-stances/test-validity.md',
    'scripts/__tests__/recoverPublishReviewLockReceiptReplay.spec.ts',
    'scripts/recoverPublishReviewLock.ts',
    'scripts/reviewPublicationBinding.ts',
    'scripts/reviewPublicationReceiptAdoption.ts',
    'scripts/trustedGithubWriteBootstrap.ts',
];
const RETARGET_SCOPE_PATHS = [
    'scripts/retargetCapabilityPlan.ts',
    'scripts/__tests__/retargetCapabilityPlan.spec.ts',
    'scripts/retargetCapabilitySnapshot.ts',
    'scripts/__tests__/retargetCapabilitySnapshot.spec.ts',
];
// Scripts the review-tooling profile must not claim: shared build helpers and the browser harness.
const SHARED_SCRIPTS = [
    'canonicalRecord',
    'evidenceSafety',
    'githubAppIdentity',
    'prContract',
    'wasm-artifacts',
    'wasmToolchainPins',
    'workspaceManifestFingerprint',
    'e2eServerIdentity',
    'loopbackOpenAiProvider',
    'offlineAudioWorkletTrace',
];
const TOOLING_REASON = 'known review tooling; security/static checks without end-to-end execution';
const PRODUCT_REASON = 'product, shared, deleted, renamed, or unclassified path; broad validation';
const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\bvi\.mock)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function resolveRelativeImport(importer: string, specifier: string): string {
    const base = posix.join(posix.dirname(importer), specifier);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`];
    const found = candidates.find((candidate) => /\.tsx?$/.test(candidate) && existsSync(resolve(candidate)));
    if (found === undefined) {
        throw new Error(`${importer} imports unresolved ${specifier}`);
    }
    return found;
}

function relativeImportClosure(roots: readonly string[]): string[] {
    const reached = new Set<string>();
    const pending = [...roots];
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
        if (reached.has(path)) {
            continue;
        }
        reached.add(path);
        for (const [statement, specifier] of readFileSync(resolve(path), 'utf8').matchAll(RELATIVE_IMPORT)) {
            if (specifier === undefined) {
                throw new Error(`${path} import ${statement} captured no specifier`);
            }
            pending.push(resolveRelativeImport(path, specifier));
        }
    }
    return [...reached].sort();
}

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
        expect(Object.keys(plan).sort()).toEqual(['profile', 'reasons', 'version']);
        expect(plan).not.toHaveProperty('codeql');
    });

    it('runs no code validation for documentation', () => {
        expect(selectValidationPlan(['docs/06-testing.md', 'AGENTS.md'])).toMatchObject({
            profile: 'docs',
        });
    });

    it('treats documentation PNGs as docs and every other image as product', () => {
        expect(selectValidationPlan(['README.md', 'docs/concrete-pulse.png'])).toMatchObject({
            profile: 'docs',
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
        });
    });

    it('keeps known review tooling security checked in the tooling profile', () => {
        expect(
            selectValidationPlan(['scripts/publishReview.ts', 'scripts/__tests__/reviewDossier.spec.ts'])
        ).toMatchObject({ profile: 'tooling' });
    });

    it.each(REVIEW_HELPER_STEMS)('admits exact review helper source and matching spec %s', (stem) => {
        for (const path of [`scripts/${stem}.ts`, `scripts/__tests__/${stem}.spec.ts`]) {
            expect(selectValidationPlan([path]), path).toMatchObject({ profile: 'tooling' });
        }
    });

    it('admits only the exact structural-admission helper paths and keeps mixed or unknown edits broad', () => {
        const helperPaths = [
            'scripts/reviewStructuralAdmission.ts',
            'scripts/__tests__/reviewStructuralAdmission.spec.ts',
        ];
        expect(selectValidationPlan(helperPaths)).toMatchObject({ profile: 'tooling' });
        for (const path of [
            'scripts/reviewStructuralAdmissionFuture.ts',
            'scripts/__tests__/reviewStructuralAdmissionFuture.spec.ts',
            'src/modules/Arrangement/presentations/views/Timeline.tsx',
        ]) {
            expect(selectValidationPlan([...helperPaths, path]), path).toMatchObject({
                profile: 'broad',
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
        ).toMatchObject({ profile: 'tooling' });
    });

    it.each(REVIEW_SPEC_ONLY_STEMS)('admits the review-only spec %s but not a same-named source', (stem) => {
        expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`])).toMatchObject({
            profile: 'tooling',
        });
        expect(selectValidationPlan([`scripts/${stem}.ts`]).profile).toBe('broad');
    });

    it.each(['recoverDeliveryLock3437', 'recoverPublishReviewLock5008'])(
        'admits terminal-decimal review incident spec %s but not its source',
        (stem) => {
            expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`])).toMatchObject({
                profile: 'tooling',
            });
            expect(selectValidationPlan([`scripts/${stem}.ts`]).profile).toBe('broad');
        }
    );

    it('records a reason for every path, in input order', () => {
        const paths = ['README.md', 'scripts/reviewRepair.ts', 'src/app/bootstrap.ts'];
        expect(selectValidationPlan(paths).reasons.map((entry) => entry.path)).toEqual(paths);
    });

    it.each(RELEASE_METADATA)('keeps release metadata %s narrow', (path) => {
        expect(selectValidationPlan([path])).toMatchObject({ profile: 'tooling' });
    });

    it('keeps release metadata narrow beside review helpers', () => {
        expect(selectValidationPlan([...RELEASE_METADATA, 'scripts/reviewRepair.ts'])).toMatchObject({
            profile: 'tooling',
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
        });
        expect(selectValidationPlan(['README.md', 'scripts/reviewRepair.ts']).profile).toBe('tooling');
    });

    it('keeps a package.json change broad unless the caller proved it an operational script route', () => {
        expect(selectValidationPlan(['package.json'])).toMatchObject({ profile: 'broad' });
        expect(selectValidationPlan(['package.json'], true)).toMatchObject({ profile: 'tooling' });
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

describe('required validation plan classification', () => {
    const broadWithReason = (path: string, reason: string) => {
        const plan = selectValidationPlan([path]);
        expect(plan, path).toMatchObject({ profile: 'broad' });
        expect(plan.reasons, path).toEqual([{ path, reason }]);
    };

    it.each(SHARED_SCRIPTS)('keeps shared or browser-owned script %s on broad validation', (stem) => {
        for (const path of [`scripts/${stem}.ts`, `scripts/__tests__/${stem}.spec.ts`]) {
            expect(selectValidationPlan([path]), path).toMatchObject({ profile: 'broad' });
        }
    });

    it('keeps every resource guard spec and the scripts it reaches off the tooling profile', () => {
        const closure = relativeImportClosure(RESOURCE_GUARD_SPECS);
        expect(closure).toEqual(
            expect.arrayContaining([
                ...RESOURCE_GUARD_SPECS,
                'scripts/resourceGuard.ts',
                'scripts/resourceGuardProcessStart.ts',
                'scripts/resourceGuardProcessTree.ts',
                'scripts/resourceGuardStorage.ts',
                'scripts/pnpmModulesPreflight.ts',
            ])
        );
        expect(closure.every((path) => path.startsWith('scripts/'))).toBe(true);
        expect(closure.filter((path) => selectValidationPlan([path]).profile !== 'broad')).toEqual([]);
        for (const path of [
            'scripts/resourceGuardProcessStart.ts',
            'scripts/resourceGuardProcessTree.ts',
            'scripts/resourceGuardStorage.ts',
        ]) {
            expect(selectValidationPlan([path])).toMatchObject({ profile: 'broad' });
        }
    });

    it.each([
        'scripts/reviewPublicationFuture.ts',
        'scripts/__tests__/agentDeliveryScriptsLookalike.spec.ts',
        'scripts/__tests__/recoverPublishReviewLock5008Extra.spec.ts',
        'scripts/recoverPublishReviewLock5008.ts',
        'scripts/nested/reviewPublicationBinding.ts',
        'scripts/__tests__/nested/reviewPublicationBinding.spec.ts',
    ])('keeps unclassified lookalike or nested script %s on broad validation', (path) => {
        expect(selectValidationPlan([path])).toMatchObject({ profile: 'broad' });
    });

    it('keeps known review tooling and guidance in the tooling scope', () => {
        const plan = selectValidationPlan(REVIEW_GUIDANCE_PATHS);
        expect(plan).toMatchObject({ profile: 'tooling' });
        expect(plan.reasons.map(({ path }) => path)).toEqual(REVIEW_GUIDANCE_PATHS);
    });

    it('keeps review preparation and delivery tooling in tooling scope', () => {
        const plan = selectValidationPlan(REVIEW_DELIVERY_PATHS);
        expect(plan).toMatchObject({ profile: 'tooling' });
        expect(plan.reasons.map(({ path }) => path)).toEqual(REVIEW_DELIVERY_PATHS);
    });

    it('keeps the exact seven-path review receipt change in the tooling profile', () => {
        const plan = selectValidationPlan(PR_5158_SCOPE_PATHS);
        expect(plan).toMatchObject({ profile: 'tooling' });
        expect(plan.reasons).toEqual(
            PR_5158_SCOPE_PATHS.map((path, index) => ({
                path,
                reason: index < 2 ? 'documentation; no code validation' : TOOLING_REASON,
            }))
        );
    });

    it('admits exact retarget helper paths while their package change stays broad', () => {
        expect(selectValidationPlan(RETARGET_SCOPE_PATHS)).toMatchObject({ profile: 'tooling' });
        expect(selectValidationPlan([...RETARGET_SCOPE_PATHS, 'package.json'])).toMatchObject({
            profile: 'broad',
        });
    });

    it.each(['cleanupLanes', 'installCleanupLanes', 'laneActivity'])(
        'selects cleanup tooling and its exact spec for %s',
        (name) => {
            for (const path of [`scripts/${name}.ts`, `scripts/__tests__/${name}.spec.ts`]) {
                expect(selectValidationPlan([path]), path).toMatchObject({ profile: 'tooling' });
            }
        }
    );

    it.each(NEW_REVIEW_TOOLING_PATHS)('recognizes added review tooling path %s', (path) => {
        expect(selectValidationPlan([path])).toMatchObject({ profile: 'tooling' });
    });

    it.each([...RELEASE_METADATA, ...REVIEW_REPAIR_TOOLING])(
        'keeps known tooling source %s in tooling scope',
        (path) => {
            expect(selectValidationPlan([path])).toMatchObject({ profile: 'tooling' });
        }
    );

    it('keeps release metadata and review helpers narrow together', () => {
        expect(selectValidationPlan(RELEASE_METADATA)).toMatchObject({ profile: 'tooling' });
        expect(selectValidationPlan([...RELEASE_METADATA, 'scripts/prepareReview.ts'])).toMatchObject({
            profile: 'tooling',
        });
        expect(selectValidationPlan([...RELEASE_METADATA, ...REVIEW_REPAIR_TOOLING])).toMatchObject({
            profile: 'tooling',
        });
    });

    it('preserves unknown release and WASM, product, and config fallback when metadata changes', () => {
        for (const path of [
            'release/new-release-metadata.json',
            'release/wasm-artifacts.json',
            'public/wasm/manifest.json',
            'src/app/bootstrap.ts',
            'vite.config.ts',
            'package.json',
            'tests/e2e/undo.spec.ts',
        ]) {
            expect(selectValidationPlan([...RELEASE_METADATA, path]).profile, path).toBe('broad');
        }
    });

    it('keeps mixed guidance with product, build or unknown paths broad', () => {
        for (const path of [
            'src/app/bootstrap.ts',
            'package.json',
            'scripts/newBuildStep.ts',
            'scripts/semanticReview/newBuildStep.ts',
        ]) {
            expect(selectValidationPlan([...REVIEW_GUIDANCE_PATHS, path]), path).toMatchObject({ profile: 'broad' });
        }
    });

    it('keeps mixed delivery tooling with product, unknown and lookalike paths broad', () => {
        expect(selectValidationPlan([...REVIEW_DELIVERY_PATHS, 'src/app/bootstrap.ts'])).toMatchObject({
            profile: 'broad',
        });
        for (const path of [
            'scripts/newBuildStep.ts',
            'scripts/agentDeliveryScriptsLookalike.ts',
            'scripts/__tests__/agentDeliveryScriptsLookalike.spec.ts',
        ]) {
            expect(selectValidationPlan([...REVIEW_DELIVERY_PATHS, path]), path).toMatchObject({
                profile: 'broad',
            });
        }
    });

    it('keeps either side of a rename or deletion in the classification', () => {
        const renames = [
            ['scripts/prepareReviewEntry.ts', 'scripts/newBuildStep.ts'],
            ['scripts/reviewRiskPolicy.ts', 'scripts/newBuildStep.ts'],
            ['release/open-source-inventory.json', 'release/future.json'],
        ] as const;
        for (const [known, unknown] of renames) {
            for (const [from, to] of [
                [known, unknown],
                [unknown, known],
            ]) {
                const plan = selectValidationPlan(parseChangedPaths(`R100\0${from}\0${to}\0`));
                expect(plan.profile, `${from} -> ${to}`).toBe('broad');
            }
        }
        expect(selectValidationPlan(parseChangedPaths('D\0scripts/prepareReviewEntry.ts\0')).profile).toBe('tooling');
    });

    it(
        'plans immutable review-tooling changes narrowly, but widens mixed product, config and unknown changes',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            writeFileSync(join(root, '.gitignore'), 'output\npr-validation-scope.json\n');
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.gitignore']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            for (const path of RELEASE_METADATA) {
                mkdirSync(join(root, 'release'), { recursive: true });
                writeFileSync(join(root, path), '{}\n');
            }
            git(['add', ...RELEASE_METADATA]);
            git(['commit', '--quiet', '-m', 'release metadata only']);
            const output = join(root, 'output');
            const planAt = (startingSha: string) => {
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        BASE_SHA: startingSha,
                        HEAD_SHA: git(['rev-parse', 'HEAD']),
                        GITHUB_OUTPUT: output,
                    },
                });
                expect(result.status, result.stderr).toBe(0);
                const manifest: unknown = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
                return manifest;
            };
            expect(planAt(base)).toMatchObject({
                profile: 'tooling',
                reasons: [...RELEASE_METADATA].sort().map((path) => ({ path, reason: TOOLING_REASON })),
            });
            const nodePaths = ['scripts/prepareReview.ts', 'scripts/reviewBundleRecovery.ts', ...REVIEW_REPAIR_TOOLING];
            for (const path of nodePaths) {
                mkdirSync(join(root, dirname(path)), { recursive: true });
                writeFileSync(join(root, path), 'export const fixture = true;\n');
            }
            git(['add', ...nodePaths]);
            git(['commit', '--quiet', '-m', 'Node-only review tooling']);
            expect(planAt(base)).toMatchObject({
                profile: 'tooling',
                reasons: [...RELEASE_METADATA, ...nodePaths].sort().map((path) => ({ path, reason: TOOLING_REASON })),
            });
            expect(readFileSync(output, 'utf8')).toContain('profile=tooling\nlint=');
            mkdirSync(join(root, 'src/app'), { recursive: true });
            writeFileSync(join(root, 'src/app/bootstrap.ts'), '// product fixture\n');
            writeFileSync(join(root, 'vite.config.ts'), '// config fixture\n');
            git(['add', 'src/app/bootstrap.ts', 'vite.config.ts']);
            git(['commit', '--quiet', '-m', 'mixed product and config']);
            expect(planAt(base)).toMatchObject({ profile: 'broad' });
            const broadHead = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'scripts/newBuildStep.ts'), 'export const fixture = true;\n');
            git(['add', 'scripts/newBuildStep.ts']);
            git(['commit', '--quiet', '-m', 'unknown module']);
            expect(planAt(broadHead)).toMatchObject({ profile: 'broad' });
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it.each([
        'scripts/__tests__/restampWasmInventory.spec.ts',
        'scripts/resourceGuard.ts',
        'scripts/gen-daw-dsp-worklet.ts',
        'scripts/buildElectronPreload.ts',
        'scripts/e2eServerIdentity.ts',
        'release/web-artifact-manifest.json',
        '.agents/skills/review-stances/stances.json',
        'crates/daw-dsp/README.md',
        '.gitleaksignore',
        '.gitleaks.toml',
    ])('keeps repository tooling %s on broad validation with its reason', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it('keeps both sides of the dependency-cruiser CJS config move on broad validation', () => {
        const oldPath = '.dependency-cruiser.types.cjs';
        const newPath = 'scripts/boundaries/dependency-cruiser.types.cjs';
        for (const paths of [[oldPath], [newPath], parseChangedPaths(`R100\0${oldPath}\0${newPath}\0`)]) {
            expect(selectValidationPlan(paths)).toMatchObject({ profile: 'broad' });
        }
    });

    it('keeps a deleted scripts file broad and either product side of a rename broad', () => {
        expect(selectValidationPlan(parseChangedPaths('D\0scripts/oldBuildStep.ts\0')).profile).toBe('broad');
        for (const diff of [
            'R100\0src/app/bootstrap.ts\0scripts/bootstrap.ts\0',
            'R100\0scripts/bootstrap.ts\0src/app/bootstrap.ts\0',
            'R100\0crates/daw-dsp/src/a.rs\0src/app/bootstrap.ts\0',
            'R100\0src/app/AGENTS.md\0src/app/bootstrap.ts\0',
            'R100\0src/a/__tests__/x.spec.ts\0src/a/x.ts\0',
            'R100\0src/a/x.ts\0src/a/__tests__/x.spec.ts\0',
        ]) {
            expect(selectValidationPlan(parseChangedPaths(diff)).profile, diff).toBe('broad');
        }
    });

    it.each(['.gitleaksignore', '.gitleaks.toml'])('preserves broad validation selection for %s', (path) => {
        expect(selectValidationPlan([path])).toMatchObject({ profile: 'broad' });
    });

    it.each(['.gitleaksignore.bak', '.gitleaks.toml.bak', 'config/.gitleaksignore', 'config/.gitleaks.toml'])(
        'classifies unrecognized scanner path %s as a product path',
        (path) => {
            broadWithReason(path, PRODUCT_REASON);
        }
    );

    it.each([
        'scripts/gen-daw-dsp-worklet.ts',
        'scripts/boundaries/dependency-cruiser.types.cjs',
        '.gitleaksignore',
        '.gitleaks.toml',
    ])('keeps %s broad beside a product path', (toolingPath) => {
        expect(selectValidationPlan([toolingPath, 'src/app/bootstrap.ts']).profile).toBe('broad');
    });

    it('classifies Markdown inside product trees on the product route', () => {
        broadWithReason('src/modules/Tuner/notes.md', PRODUCT_REASON);
    });

    it.each([
        'src/app/AGENTS.md',
        'src/modules/Tuner/CLAUDE.md',
        'src/infra/ZCODE.md',
        'src/modules/GrandBoule/GEMINI.md',
        'src/app/CODEX.md',
        'src/app/KIMI.md',
        'tests/e2e/AGENTS.md',
    ])('keeps per-vendor agent guidance %s on broad validation with its reason', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it.each([
        'public/AGENTS.md',
        'src/modules/Tuner/notes.md',
        'src/app/agents.md',
        'src/app/AGENTS.mdx',
        'src/app/AGENTS.md.bak',
        'src/app/NOTAGENTS.md',
        'src/modules/Tuner/README.md',
    ])('classifies non-guidance Markdown %s as a product path', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it.each([
        '.dependency-cruiser-known-violations.json',
        '.dependency-cruiser-known-violations-worker-spawns.json',
        '.dependency-cruiser-known-violations-reachability.json',
        '.dependency-cruiser-known-violations-types.json',
        '.dependency-cruiser-known-violations-tests.json',
        '.dependency-cruiser-warning-census.json',
    ])('keeps deletion of %s on broad validation', (path) => {
        expect(selectValidationPlan(parseChangedPaths(`D\0${path}\0`)).profile).toBe('broad');
    });

    it.each([
        'crates/sourdaw-native/src/lib.rs',
        'crates/daw-dsp/src/filters.rs',
        'crates/daw-dsp/Cargo.toml',
        'Cargo.toml',
        'Cargo.lock',
        'rust-toolchain.toml',
        '.github/workflows/nightly.yml',
        'evidence/agent-campaign/corpora/held-out.json',
        '.dependency-cruiser.cjs',
        '.dependency-cruiser.shared.cjs',
        '.dependency-cruiser-known-violations-contract-reexports.json',
        '.dependency-cruiser.module-tiers.cjs',
        '.dependency-cruiser-known-violations.json',
        '.dependency-cruiser-warning-census.json',
        '.prettierignore',
        '.prettierrc',
        '.editorconfig',
        '.oxlintrc.json',
        '.oxlint-plugins.json',
        '.oxlint-quality.json',
        'eslint.config.mjs',
        'eslint.size-baseline.mjs',
        'eslint.size-baseline.d.mts',
        'eslint-suppressions.json',
        'oxlint.craft-baseline.mjs',
        'oxlint.craft-baseline.d.mts',
        'oxlint-quality-baseline.json',
        'knip.json',
        'tsconfig.eslint.json',
        'tsconfig.eslint-config.json',
    ])('keeps repository tooling %s on broad validation with its reason', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it.each([
        'public/wasm/daw-dsp/daw_dsp_bg.wasm',
        'src/modules/AudioEngine/wasm/daw_dsp.js',
        'crates/daw-dsp/src/grinder/nam/fixtures/lstm.nam',
        'crates/daw-dsp/src/foo.json',
        'src/foo.rs',
        '.github/workflows/health-gates.yml',
        '.github/workflows/nightly.yaml',
        'cratesx/foo.rs',
        'src/crates/foo.ts',
        'evidencex/manifest.json',
        'electron/main.ts',
        'tsconfig.json',
        'tsconfig.app.json',
        'tsconfig.e2e.json',
        'tests/tsconfig.json',
        'vite.config.ts',
        'playwright.config.ts',
        '.gitignore',
        'src/.prettierrc',
        'config/.oxlintrc.json',
        '.dependency-cruiser.cjs.bak',
        '.dependency-cruiserx/rules.cjs',
        'src/.dependency-cruiser.cjs',
        'config/.dependency-cruiser-known-violations.json',
    ])('classifies near-miss or product path %s as a product path', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it.each([
        'src/modules/AudioEngine/repositories/devices/toneShaping/__tests__/createDeEsser.spec.ts',
        'src/modules/Tuner/presentations/views/__tests__/TunerPanel.integration.spec.tsx',
        'src/modules/Tuner/useCases/detectPitch.test.ts',
    ])('keeps a lone unit spec %s on broad validation with its reason', (path) => {
        broadWithReason(path, PRODUCT_REASON);
    });

    it.each([
        'src/modules/BrowserAi/useCases/__tests__/ddspRenderProbe.ts',
        'src/modules/Tuner/presentations/views/__tests__/tunerFixture.ts',
        'src/modules/Tuner/presentations/views/TunerPanel.e2e.spec.ts',
        'src/modules/Tuner/presentations/views/__tests__/TunerPanel.SPEC.ts',
        'electron/main/__tests__/foo.spec.ts',
    ])('classifies non-unit test helper %s as a product path', (path) => {
        const plan = selectValidationPlan([path]);
        expect(plan.profile).toBe('broad');
        expect(plan.reasons[0]?.reason).toBe(PRODUCT_REASON);
    });

    it('names the defect when a diff record is malformed', () => {
        expect(() => parseChangedPaths('')).toThrow('empty');
        expect(() => parseChangedPaths('M\0src/app.ts')).toThrow('NUL terminated');
        expect(() => parseChangedPaths('R100\0old\0')).toThrow('Invalid changed path');
        expect(() => parseChangedPaths('X\0unknown\0')).toThrow('Unsupported diff status');
        expect(() => parseChangedPaths('M\0../outside\0')).toThrow('Invalid changed path');
    });

    it('keeps a shared product path beside a unit spec broad', () => {
        expect(
            selectValidationPlan(['src/modules/Tuner/useCases/__tests__/detectPitch.spec.ts', 'src/app/bootstrap.ts'])
                .profile
        ).toBe('broad');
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
        'writes the profile, lint outputs and never a browser output',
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
            expect(docs).toMatchObject({ version: 2, profile: 'docs' });
            const output = readFileSync(join(root, 'github-output'), 'utf8');
            expect(output).toMatch(/^profile=docs\nlint=/u);
            expect(output).not.toMatch(/browser|matrix|codeql/u);

            git('checkout', '-q', 'main');
            git('checkout', '-q', '-b', 'e2e');
            writeFileSync(join(root, 'tests/e2e/tuner.spec.ts'), 'export const a = 2;\n');
            git('commit', '-q', '-am', 'e2e change');
            const e2e = plan(root, base, git('rev-parse', 'HEAD'));
            expect(e2e).toMatchObject({ profile: 'broad' });
            expect(e2e).not.toHaveProperty('matrix');
            expect(e2e).not.toHaveProperty('browser');
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'writes v2 identity, canonical change records, diff summary and a content digest',
        () => {
            const root = temporaryRoot();
            mkdirSync(join(root, 'src'), { recursive: true });
            mkdirSync(join(root, 'scripts'), { recursive: true });
            mkdirSync(join(root, 'docs'), { recursive: true });
            writeFileSync(join(root, '.gitignore'), 'github-output\npr-validation-scope.json\n');
            writeFileSync(join(root, 'src/keep.ts'), 'export const keep = 1;\n');
            writeFileSync(join(root, 'scripts/mode.ts'), 'export const mode = 1;\n');
            writeFileSync(join(root, 'docs/old.md'), '# old\n\nline\n');
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('init', '-q', '-b', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Scope test');
            git('config', 'core.filemode', 'true');
            git('add', '.');
            git('commit', '-q', '-m', 'base');
            const base = git('rev-parse', 'HEAD');

            git('checkout', '-q', '-b', 'candidate');
            renameSync(join(root, 'docs/old.md'), join(root, 'docs/new.md'));
            chmodSync(join(root, 'scripts/mode.ts'), 0o755);
            git('add', '-A');
            git('commit', '-q', '-m', 'rename and mode change');
            const head = git('rev-parse', 'HEAD');

            const manifest = plan(root, base, head);
            expect(manifest).toMatchObject({ version: 2, profile: 'broad', base, head, checkout: head });
            const changes = manifest.changes as { path: string; status: string }[];
            expect(changes.map((entry) => entry.path)).toEqual(['docs/new.md', 'docs/old.md', 'scripts/mode.ts']);
            expect(changes.map((entry) => entry.status)).toEqual([
                expect.stringMatching(/^R\d+$/u),
                expect.stringMatching(/^R\d+$/u),
                'M',
            ]);
            const diffSummary = manifest.diffSummary as string[];
            expect(diffSummary).toContain('mode change 100644 => 100755 scripts/mode.ts');
            expect(
                diffSummary.some(
                    (line) => line.startsWith('rename ') && line.includes('old.md') && line.includes('new.md')
                )
            ).toBe(true);

            const { digest, ...content } = manifest;
            expect(typeof digest).toBe('string');
            expect(manifestDigest(content)).toBe(digest);
            expect(manifestDigest({ ...content, head: 'f'.repeat(40) })).not.toBe(digest);
            expect(readFileSync(join(root, 'github-output'), 'utf8')).toMatch(/^profile=broad\nlint=/u);
            expect(plan(root, base, head)).toEqual(manifest);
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
        'emits focused lint targets, declared skips and explicit full lint only for rule, config or baseline edits',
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
            const plan = (head: string) => {
                const result = runPlan(root, base, head, output);
                expect(result.status, result.stderr).toBe(0);
                const manifest = readManifest(root);
                expect(readFileSync(output, 'utf8')).toMatch(new RegExp('^profile=broad\\nlint=\\{.*\\}\\n$', 'u'));
                expect(readLintOutput(output)).toEqual(manifest.lint);
                return manifest.lint;
            };
            const filesExpected = (path: string, status: string) => ({
                mode: 'files' as const,
                diff: `${status}\0${path}\0`,
                changes: [{ path, status }],
                files: [path],
                skipped: [],
            });
            const cases: [
                name: string,
                path: string,
                source: string,
                expected:
                    | { mode: 'full'; reason: string }
                    | {
                          mode: 'files';
                          diff: string;
                          changes: { path: string; status: string }[];
                          files: string[];
                          skipped: { path: string; reason: string }[];
                      }
                    | {
                          mode: 'skipped';
                          diff: string;
                          changes: { path: string; status: string }[];
                          skipped: { path: string; reason: string }[];
                      },
            ][] = [
                [
                    'native',
                    native,
                    'fn changed() {}\n',
                    {
                        mode: 'skipped',
                        diff: `M\0${native}\0`,
                        changes: [{ path: native, status: 'M' }],
                        skipped: [{ path: native, reason: 'not-a-lint-target' }],
                    },
                ],
                ['body', spec, after, filesExpected(spec, 'M')],
                ['outside', spec, `${after}export const outside = 1;\n`, filesExpected(spec, 'M')],
                [
                    'dependency',
                    spec,
                    after.replace('expect(2)', "void import('./other'); expect(2)"),
                    filesExpected(spec, 'M'),
                ],
                ['config', '.oxlintrc.json', '{}\n', { mode: 'full', reason: 'lint-rule-config-or-baseline' }],
                ['global', spec, after.replace("import { expect, it } from 'vitest';\n", ''), filesExpected(spec, 'M')],
                ['syntax', spec, after.replace('expect(2)', 'const = 2; expect(2)'), filesExpected(spec, 'M')],
            ];
            for (const [name, path, source, expected] of cases) {
                git('checkout', '-qb', name, base);
                write(path, source);
                const head = commit(name);
                const withoutCheckout = expected.mode === 'full' ? expected : { ...expected, checkout: head };
                expect(plan(head), `${name} without an integration checkout`).toEqual(withoutCheckout);
                git('checkout', '-qb', `integration-${name}`, 'main');
                git('merge', '-q', '--no-ff', '-m', name, head);
                const checkout = git('rev-parse', 'HEAD');
                const withCheckout = expected.mode === 'full' ? expected : { ...expected, checkout };
                expect(plan(head), name).toEqual(withCheckout);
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
                expect(readFileSync(output, 'utf8')).toContain(`profile=${String(plan.profile)}\nlint=`);
                return plan;
            };
            const expectRefusal = (base: string, head: string) => {
                const result = runPlan(root, base, head, output);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('not a two-parent merge of the candidate head');
            };
            const expectBroad = (base: string, head: string) => {
                expect(planAt(base, head)).toMatchObject({ profile: 'broad' });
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
                reasons: expect.arrayContaining([
                    {
                        path: 'package.json',
                        reason: 'known operational script route; security/static checks without end-to-end execution',
                    },
                ]),
            });
            expect(readFileSync(output, 'utf8')).toMatch(/^profile=tooling\nlint=/u);
            writePackage(
                packageText({ ...known, surprise: 'node scripts/other.ts' }, { dependencies: { new: '1.0.0' } })
            );
            expect(planAt(base, head).profile).toBe('tooling');
            writePackage(packageText(baseline));
            const removalHead = commit('remove known route');
            expect(planAt(head, removalHead)).toMatchObject({ profile: 'tooling' });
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
