import { execFileSync, spawnSync } from 'node:child_process';
import {
    appendFileSync,
    chmodSync,
    cpSync,
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { selectAffectedE2e } from '../e2eAffectedGraph';
import { TEST_FIXTURE_REASON, type TestSideRoute } from '../e2eTestSideRoute';
import {
    canNarrow,
    parseChangedPaths,
    productPathsOf,
    selectedSpecArguments,
    selectValidationPlan,
    SMOKE_SPEC,
} from '../prValidationScope';
import { changedStaticCheckers, VALIDATION_WORKFLOW } from '../prValidationWorkflowScope';
import { isVitestCollected } from '../vitestCollectionPatterns';

// Synchronous Git fixture and planner child-process work can exceed Vitest's 5000 ms default on shared CI runners.
const GIT_PLANNER_CASE_TIMEOUT_MS = 30_000;
// The serial immutable-route Git/Node matrix observed 32.4s on the shared host.
const IMMUTABLE_PACKAGE_ROUTES_TIMEOUT_MS = 60_000;
const TUNER = 'src/modules/Tuner/presentations/views/TunerPanel.tsx';
const TUNER_SPECS = ['tests/e2e/tuner.spec.ts', 'tests/e2e/tunerReferenceHomeEnd.spec.ts'] as const;
const EXPORT = 'src/modules/AudioRendering/presentations/views/ExportDialog.tsx';
const PREFERENCES = 'src/modules/Preferences/presentations/views/preferences/AppearanceSection.tsx';
const GENERAL_PREFERENCES = 'src/modules/Preferences/presentations/views/preferences/GeneralSection.tsx';
const MIDI_PREFERENCES = 'src/modules/Preferences/presentations/views/preferences/MidiSection.tsx';
const AUTO_SAVE_INTERVAL_SPEC = 'tests/e2e/autoSaveInterval.spec.ts';
const UI_SCALE_KEYBOARD_SPEC = 'tests/e2e/uiScaleKeyboardTestId.spec.ts';
const MIDI_VELOCITY_KEYBOARD_SPEC = 'tests/e2e/midiVelocityKeyboardTestId.spec.ts';
const PREFERENCE_SPECS = [
    AUTO_SAVE_INTERVAL_SPEC,
    'tests/e2e/preferencesDialogDeepTestId.spec.ts',
    'tests/e2e/shortcutBehavioralE2E.spec.ts',
    'tests/e2e/browserDisplayScale.spec.ts',
    'tests/e2e/transportResponsive.spec.ts',
    'tests/e2e/pianoRollDockAcceptance.spec.ts',
    UI_SCALE_KEYBOARD_SPEC,
    MIDI_VELOCITY_KEYBOARD_SPEC,
];
const MIXER = 'src/modules/MixerConsole/presentations/views/MixerPanel.tsx';
const EXPANDED_MIXER = 'src/modules/MixerConsole/presentations/views/Mixer/ExpandedChannelStrip.tsx';
const MASTER_MIXER = 'src/modules/MixerConsole/presentations/views/Mixer/MasterChannelStrip.tsx';
const SOLO_SAFE_SPEC = 'tests/e2e/soloSafeToggleTestId.spec.ts';
const MASTER_GAIN_SPECS = ['tests/e2e/masterChannelTestId.spec.ts', 'tests/e2e/masterGainKeyboardTestId.spec.ts'];
const TRANSPORT = 'src/modules/WorkspaceShell/presentations/views/Transport/TransportControls.tsx';
const METRONOME_VOLUME_SPEC = 'tests/e2e/metronomeVolumeSliderTestId.spec.ts';
const COUNT_IN_CYCLE_SPEC = 'tests/e2e/countInCycleTestId.spec.ts';
const MIXER_SPECS_FOR_CONTROLS = [
    'mixer',
    'mixerAdvanced',
    'mixerAiHealthTestId',
    'mixerBusMasterChain',
    'mixerChannelGainTestId',
    'mixerChannelWidthKeyboardTestId',
    'mixerDeepTemplateTestId',
    'mixerFullWorkflowTestId',
    'mixerSnapshotRecallTestId',
    'mixerSnapshotTestId',
    'mixerSendsRoutingTestId',
    'mixerStripDeviceChain',
    'mixerTestId',
    'mixerUndoRedo',
    'mixerWidthSendsTestId',
    'soloSafeToggleTestId',
    'masterChannelTestId',
    'masterGainKeyboardTestId',
].map((name) => `tests/e2e/${name}.spec.ts`);
const TRANSPORT_SPECS_FOR_CONTROLS = [
    'transport',
    'transportAdvanced',
    'transportAndWorkspaceDeep',
    'transportCompleteLifecycle',
    'transportDeep',
    'transportResponsive',
    'transportTemplateTestId',
    'transportTestId',
    'mixerUndoRedo',
    'metronomeVolumeSliderTestId',
    'countInCycleTestId',
].map((name) => `tests/e2e/${name}.spec.ts`);
const INVENTORY = [SMOKE_SPEC, ...TUNER_SPECS, 'tests/e2e/undo.spec.ts'];

describe('graph-backed browser selection', () => {
    it('selects an affected feature plus unowned specs and leaves unrelated hardware out', () => {
        const crust = 'tests/e2e/crustAttackTimeTestId.spec.ts';
        const ai = 'tests/e2e/browserAiWebGpuAdmission.spec.ts';
        const inventory = [...INVENTORY, crust, ai];
        const selected = selectAffectedE2e(
            [TUNER],
            inventory,
            {
                version: 1,
                owners: ['BrowserAi', 'Crust', 'Tuner'],
                entries: [
                    ...TUNER_SPECS.map((spec) => ({ spec, owners: ['Tuner'] })),
                    { spec: crust, owners: ['Crust'] },
                    { spec: ai, owners: ['BrowserAi'] },
                ],
            },
            [
                { source: TUNER, dependencies: [] },
                { source: 'src/modules/Tuner/presentations/views/index.ts', dependencies: [{ resolved: TUNER }] },
                {
                    source: 'src/modules/WorkspaceShell/presentations/views/AppShell.tsx',
                    dependencies: [{ resolved: 'src/modules/Tuner/presentations/views/index.ts' }],
                },
            ]
        );
        expect(selected.kind).toBe('narrow');
        const plan = selectValidationPlan([TUNER], inventory, new Map(), false, selected);
        expect(allSelected(plan)).toEqual([...TUNER_SPECS, 'tests/e2e/undo.spec.ts'].sort());
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: false });
    });

    // Four planner invocations collect the real Playwright suite, alongside a direct list check.
    it.each([
        ['deletes', (git: (args: string[]) => string) => git(['rm', '--quiet', 'docs/retired.md'])],
        ['renames', (git: (args: string[]) => string) => git(['mv', 'docs/retired.md', 'docs/moved.md'])],
    ])(
        'widens a module-only candidate when only the integration delta %s a path',
        (_name, change) => {
            const root = temporaryRoot();
            const source = 'src/modules/Tuner/presentations/views/TunerPanel.tsx';
            const crust = 'tests/e2e/crustAttackTimeTestId.spec.ts';
            const specs = [SMOKE_SPEC, TUNER_SPECS[0], crust];
            for (const path of [
                source,
                ...specs,
                'scripts/e2eSuiteOwners.json',
                'docs/retired.md',
                'public/fixture.js',
            ]) {
                mkdirSync(join(root, path.slice(0, path.lastIndexOf('/'))), { recursive: true });
            }
            writeFileSync(join(root, source), 'export const TunerPanel = "needle";\n');
            writeFileSync(join(root, 'docs/retired.md'), 'retired\n');
            writeFileSync(join(root, 'public/fixture.js'), 'export const fixedAsset = true;\n');
            writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.' } }));
            writeFileSync(
                join(root, 'scripts/e2eSuiteOwners.json'),
                JSON.stringify({
                    version: 1,
                    owners: ['Crust', 'Tuner'],
                    entries: [
                        { spec: TUNER_SPECS[0], owners: ['Tuner'] },
                        { spec: crust, owners: ['Crust'] },
                    ],
                })
            );
            for (const spec of specs) {
                writeFileSync(
                    join(root, spec),
                    `import { test, expect } from '@playwright/test';\ntest('${spec}', () => expect(true).toBe(true));\n`
                );
            }
            fixturePlaywright(root);
            writeFileSync(
                join(root, 'playwright.config.mjs'),
                "export default { testDir: './tests/e2e', projects: [{ name: 'chromium' }] };\n"
            );
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git(['init', '--quiet', '-b', 'trunk']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', 'src', 'public', 'scripts', 'tests', 'docs', 'tsconfig.json']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            git(['checkout', '--quiet', '-b', 'feature']);
            writeFileSync(join(root, source), 'export const TunerPanel = "strobe";\n');
            git(['add', source]);
            git(['commit', '--quiet', '-m', 'change tuner panel']);
            const head = git(['rev-parse', 'HEAD']);
            git(['checkout', '--quiet', 'trunk']);
            git(['merge', '--quiet', '--no-ff', '--no-commit', 'feature']);
            change(git);
            git(['commit', '--quiet', '-m', 'integration moves a documentation path']);
            const output = join(root, 'github-output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                typeof selectValidationPlan
            >;
            expect(allSelected(plan)).toEqual([crust, TUNER_SPECS[0]].sort());
            expect(plan.reasons.some((row) => row.reason.startsWith('affected feature owners'))).toBe(false);
        },
        60_000
    );

    it(
        'emits a narrowed immutable-head plan that Playwright collects as exact files',
        () => {
            const root = temporaryRoot();
            const source = 'src/modules/Tuner/presentations/views/TunerPanel.tsx';
            const barrel = 'src/modules/Tuner/presentations/views/index.ts';
            const shell = 'src/modules/WorkspaceShell/presentations/views/AppShell.tsx';
            const crust = 'tests/e2e/crustAttackTimeTestId.spec.ts';
            const mixed = 'tests/e2e/devicePanelAllTestId.spec.ts';
            const ai = 'tests/e2e/browserAiWebGpuAdmission.spec.ts';
            const specs = [SMOKE_SPEC, TUNER_SPECS[0], crust, mixed, ai];
            for (const path of [source, barrel, shell, ...specs, 'scripts/e2eSuiteOwners.json', 'public/fixture.js']) {
                mkdirSync(join(root, path.slice(0, path.lastIndexOf('/'))), { recursive: true });
            }
            writeFileSync(join(root, source), 'export const TunerPanel = "needle";\n');
            writeFileSync(join(root, 'public/fixture.js'), 'export const fixedAsset = true;\n');
            writeFileSync(join(root, barrel), "export { TunerPanel } from './TunerPanel';\n");
            writeFileSync(
                join(root, shell),
                "import { TunerPanel } from '#/modules/Tuner/presentations/views';\nexport const panel = TunerPanel;\n"
            );
            writeFileSync(
                join(root, 'tsconfig.json'),
                JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['src/*'] } } })
            );
            writeFileSync(
                join(root, 'scripts/e2eSuiteOwners.json'),
                JSON.stringify({
                    version: 1,
                    owners: ['BrowserAi', 'Crust', 'Tuner'],
                    entries: [
                        { spec: TUNER_SPECS[0], owners: ['Tuner'] },
                        { spec: crust, owners: ['Crust'] },
                        { spec: ai, owners: ['BrowserAi'] },
                    ],
                })
            );
            for (const spec of specs) {
                writeFileSync(
                    join(root, spec),
                    `import { test, expect } from '@playwright/test';\ntest('${spec}', () => expect(true).toBe(true));\n`
                );
            }
            fixturePlaywright(root);
            writeFileSync(
                join(root, 'playwright.config.mjs'),
                "export default { testDir: './tests/e2e', projects: [{ name: 'chromium' }] };\n"
            );
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', 'src', 'public', 'scripts', 'tests', 'tsconfig.json']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, source), 'export const TunerPanel = "strobe";\n');
            git(['add', source]);
            git(['commit', '--quiet', '-m', 'change tuner panel']);
            const head = git(['rev-parse', 'HEAD']);
            const output = join(root, 'github-output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                typeof selectValidationPlan
            >;
            expect(allSelected(plan)).toEqual([TUNER_SPECS[0], mixed].sort());
            expect(plan.browserAi).toBe(false);
            expect(plan.reasons).toContainEqual({ path: source, reason: 'affected feature owners: Tuner' });
            expect(readFileSync(output, 'utf8')).toContain('profile=broad\nbrowser=true\nbrowser-ai=false\n');

            const playwright = spawnSync(
                join(root, 'node_modules/.bin/playwright'),
                [
                    'test',
                    '--list',
                    '--config',
                    join(root, 'playwright.config.mjs'),
                    ...selectedSpecArguments(allSelected(plan), root),
                ],
                { cwd: root, encoding: 'utf8' }
            );
            expect(playwright.status, playwright.stderr).toBe(0);
            expect(playwright.stdout).toContain('tuner.spec.ts:');
            expect(playwright.stdout).toContain('devicePanelAllTestId.spec.ts:');
            expect(playwright.stdout).not.toContain('crustAttackTimeTestId.spec.ts:');
            expect(playwright.stdout).not.toContain('browserAiWebGpuAdmission.spec.ts:');

            writeFileSync(join(root, source), 'export const TunerPanel = "dirty";\n');
            const dirty = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(dirty.status, dirty.stderr).toBe(0);
            const dirtyPlan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                typeof selectValidationPlan
            >;
            expect(allSelected(dirtyPlan)).toEqual(specs.filter((spec) => spec !== SMOKE_SPEC).sort());
            expect(dirtyPlan.browserAi).toBe(true);

            writeFileSync(join(root, source), 'export const TunerPanel = "strobe";\n');
            const renamed = 'src/modules/Tuner/presentations/views/TunerDisplayPanel.tsx';
            git(['mv', source, renamed]);
            git(['commit', '--quiet', '-m', 'rename tuner panel']);
            const renamedHead = git(['rev-parse', 'HEAD']);
            const moved = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: head, HEAD_SHA: renamedHead, GITHUB_OUTPUT: output },
            });
            expect(moved.status, moved.stderr).toBe(0);
            const movedPlan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                typeof selectValidationPlan
            >;
            expect(allSelected(movedPlan)).toEqual(specs.filter((spec) => spec !== SMOKE_SPEC).sort());
            expect(movedPlan.browserAi).toBe(true);

            writeFileSync(join(root, barrel), "export { TunerPanel } from './TunerDisplayPanel';\n");
            writeFileSync(join(root, 'public/fixture.js'), `import '../${renamed}';\n`);
            git(['add', barrel, 'public/fixture.js']);
            git(['commit', '--quiet', '-m', 'add public runtime consumer']);
            const publicBase = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, renamed), 'export const TunerPanel = "public dirty";\n');
            git(['add', renamed]);
            git(['commit', '--quiet', '-m', 'change tuner with public runtime consumer']);
            const publicHead = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'public/fixture.js'), 'export const fixedAsset = true;\n');
            const dirtyPublic = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: publicBase, HEAD_SHA: publicHead, GITHUB_OUTPUT: output },
            });
            expect(dirtyPublic.status, dirtyPublic.stderr).toBe(0);
            const dirtyPublicPlan = JSON.parse(
                readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')
            ) as ReturnType<typeof selectValidationPlan>;
            expect(allSelected(dirtyPublicPlan)).toEqual(specs.filter((spec) => spec !== SMOKE_SPEC).sort());
            expect(dirtyPublicPlan.browserAi).toBe(true);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );
});
const REVIEW_GUIDANCE_PATHS = ['.agents/skills/review-stances/correctness.md', 'scripts/prepareReview.ts'];
const REVIEW_DELIVERY_PATHS = [
    'scripts/__tests__/agentDeliveryScripts.spec.ts',
    'scripts/__tests__/prepareReview.spec.ts',
    'scripts/reviewRiskPolicy.ts',
    'scripts/savedProjectStatePaths.ts',
    'scripts/trustedGithubWriteBootstrap.ts',
];
const RELEASE_METADATA = ['release/open-source-inventory.json', 'release/dependency-license-proofs.json'];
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
];
const REVIEW_HELPER_STEMS = [
    'resolveThread',
    'reviewDossierChain',
    'reviewDossierPublication',
    'reviewDossierReassessed',
    'reviewDossierViews',
    'reviewPublicationBinding',
    'reviewAfterApproval',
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
const SHARED_OR_BROWSER_OWNED_SCRIPTS = [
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
// The tooling unit suite excludes these specs, so they and every script they reach must plan broad.
const RESOURCE_GUARD_SPECS = [
    'scripts/__tests__/resourceGuard.spec.ts',
    'scripts/__tests__/resourceGuardStorage.spec.ts',
    'scripts/__tests__/resourceGuardShowOutput.spec.ts',
];
const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\bvi\.mock)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const folders: string[] = [];
const callerTrace2Event = process.env.GIT_TRACE2_EVENT;

function temporaryRoot(): string {
    const folder = mkdtempSync(join(tmpdir(), 'pr-validation-scope-'));
    folders.push(folder);
    return folder;
}

function fixturePlaywright(root: string): void {
    const playwrightRoot = realpathSync(resolve('node_modules/playwright'));
    mkdirSync(join(root, 'node_modules/@playwright'), { recursive: true });
    const packages: [string, string][] = [
        [realpathSync(resolve('node_modules/@playwright/test')), 'node_modules/@playwright/test'],
        [playwrightRoot, 'node_modules/playwright'],
        [realpathSync(resolve(playwrightRoot, '../playwright-core')), 'node_modules/playwright-core'],
    ];
    for (const [source, destination] of packages) {
        cpSync(source, join(root, destination), { recursive: true, dereference: true });
    }
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true });
    const executable = join(root, 'node_modules/.bin/playwright');
    writeFileSync(executable, "#!/usr/bin/env node\nrequire('../playwright/cli.js');\n");
    chmodSync(executable, 0o755);
    appendFileSync(join(root, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(root, 'playwright.config.mjs'), "export default { testDir: './tests/e2e' };\n");
}

function fixtureBrowserCase(root: string, path: string): void {
    writeFileSync(join(root, path), "import { test } from '@playwright/test';\ntest('fixture', () => {});\n");
}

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

const BROAD_WITHOUT_BROWSER = {
    profile: 'broad',
    browser: false,
    browserAi: false,
    matrix: { include: [] },
} as const;

function allSelected(plan: ReturnType<typeof selectValidationPlan>): string[] {
    return plan.matrix.include.flatMap((group) => group.specs).sort();
}

function fullInventory(inventory: readonly string[]): string[] {
    return Array.from(new Set(inventory))
        .filter((spec) => spec !== SMOKE_SPEC)
        .sort();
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

describe('required affected verification', () => {
    it('admits ordinary runs in each independent static validation job', () => {
        const source = readFileSync(VALIDATION_WORKFLOW, 'utf8');
        for (const [previous, next] of [
            ['pnpm typecheck:electron', 'pnpm run typecheck:electron'],
            ['node scripts/prLintScope.ts', 'pnpm lint'],
            ['pnpm deps:validate', 'pnpm run deps:validate'],
        ]) {
            const after = source.replace(`run: ${previous}`, `run: ${next}`);
            expect(changedStaticCheckers(source, after), next).toEqual(new Set());
        }
    });

    it('requires everything outside simple static run values to match', () => {
        const source = readFileSync(VALIDATION_WORKFLOW, 'utf8');
        const run = 'run: pnpm typecheck:electron';
        const replacement = 'run: pnpm run typecheck:electron';
        const expression = '${{ inputs.profile }}';
        const after = source.replace(run, replacement);
        const changes = [
            ['browser smoke', 'tests/e2e/smoke.spec.ts --retries=0', 'tests/e2e/smoke.spec.ts --retries=1'],
            ['workflow permissions', 'pull-requests: read', 'pull-requests: write'],
            ['shared environment', 'NODE_VERSION: 26.', 'NODE_VERSION: 27.'],
            ['workflow input', 'default: broad', 'default: tooling'],
            ['workflow output', 'value: ${{ jobs.decide.outputs.e2e }}', 'value: ${{ jobs.decide.outputs.web }}'],
            ['required step', replacement, `continue-on-error: true\n        ${replacement}`],
            ['step order or shape', replacement, `${replacement}\n      - run: pnpm typecheck`],
            ['unknown job property', '  static:\n', '  static:\n    future: true\n'],
            ['duplicate key', replacement, `${replacement}\n        ${run}`],
            ['casefolded key', replacement, `${replacement}\n        Run: pnpm typecheck`],
            ['anchor', replacement, 'run: &value pnpm run typecheck:electron'],
            ['tag', replacement, 'run: !!str pnpm run typecheck:electron'],
            ['quoted value', replacement, 'run: "pnpm run typecheck:electron"'],
            ['folded value', replacement, 'run: >-\n          pnpm run typecheck:electron'],
            ['shell operator', replacement, `${replacement} || true`],
            ['job expression', replacement, `${replacement} ${expression}`],
            ['unknown command', replacement, 'run: node scripts/unclassified.ts'],
            ['dependency setup', 'run: pnpm install --frozen-lockfile', 'run: pnpm install'],
        ] as const;
        for (const [label, previous, next] of changes) {
            const ambiguous = after.replace(previous, next);
            expect(ambiguous, label).not.toBe(after);
            expect(changedStaticCheckers(source, ambiguous), label).toBeUndefined();
        }
        expect(changedStaticCheckers(source, `%YAML 1.1\n---\n${after}`)).toBeUndefined();
    });

    it('refuses an otherwise valid change when an unchanged browser job needs the static result', () => {
        const source = readFileSync(VALIDATION_WORKFLOW, 'utf8');
        const before = source.replace(/( {2}smoke:\n {4}name: [^\n]+\n {4}needs:) decide/, '$1 [decide, static]');
        const after = before.replace('run: pnpm typecheck:electron', 'run: pnpm run typecheck:electron');
        expect(before).not.toBe(source);
        expect(after).not.toBe(before);
        expect(changedStaticCheckers(before, after)).toBeUndefined();
    });

    it('refuses an otherwise valid change when both versions use YAML anchors', () => {
        const source = readFileSync(VALIDATION_WORKFLOW, 'utf8');
        const before = source.replace('permissions:\n', 'permissions: &permissions\n');
        const after = before.replace('run: pnpm typecheck:electron', 'run: pnpm run typecheck:electron');
        expect(before).not.toBe(source);
        expect(after).not.toBe(before);
        expect(changedStaticCheckers(before, after)).toBeUndefined();
    });

    const checker = 'checkValidationFixture';
    const checkerTag = `<script type="module" src="/scripts/${checker}.ts"></script>\n`;
    it.each([
        { companion: 'workflow-only static command', workflowOnly: true, browser: false },
        { companion: 'dedicated checker', browser: false },
        { companion: 'browser entry script', mixedPath: 'scripts/e2eServerIdentity.ts', browser: true },
        { companion: 'browser spec', mixedPath: 'tests/e2e/tuner.spec.ts', browser: true },
        {
            companion: 'checker referenced by the browser checkout',
            baseFile: { path: SMOKE_SPEC, contents: `export const optionalChecker = '../../scripts/${checker}.ts';\n` },
            browser: true,
        },
        {
            companion: 'checker referenced by index.html',
            baseFile: { path: 'index.html', contents: checkerTag },
            browser: true,
        },
        {
            companion: 'checker referenced by public/checker.html',
            baseFile: { path: 'public/checker.html', contents: checkerTag },
            browser: true,
        },
        {
            companion: 'computed HTML module import',
            baseFile: {
                path: 'index.html',
                contents: '<script type="module">void import("/scripts/check" + "ValidationFixture.ts");</script>\n',
            },
            browser: true,
        },
        {
            companion: 'computed checker prefix in product code',
            baseFile: {
                path: 'src/fixture.ts',
                contents: 'export const load = () => import("/scripts/che" + "ckValidationFixture.ts");\n',
            },
            browser: true,
        },
        {
            companion: 'computed import in a public loader',
            entryHtml: '<script type="module" src="/loader.js"></script>\n',
            baseFile: {
                path: 'public/loader.js',
                contents: 'void import("/scr" + "ipts/checkValidation" + "Fixture.ts");\n',
            },
            browser: true,
        },
        {
            companion: 'multiline computed HTML module import',
            baseFile: {
                path: 'index.html',
                contents:
                    '<script type="module">\nvoid import(\n  "/scr"\n  + "ipts/checkValidation"\n  + "Fixture.ts"\n);\n</script>\n',
            },
            browser: true,
        },
        {
            companion: 'ambiguous HTML before computed import',
            baseFile: {
                path: 'index.html',
                contents:
                    '<!-- <script>` -->\n<script type="module">\nvoid import("/scr" + "ipts/checkValidation" + "Fixture.ts");\n</script>\n',
            },
            browser: true,
        },
        {
            companion: 'script directory template in a browser helper',
            baseFile: {
                path: 'tests/e2e/fixture.ts',
                contents: 'export const load = (name: string) => import(`../../scripts/${name}.ts`);\n',
            },
            browser: true,
        },
        {
            companion: 'script directory glob in browser configuration',
            baseFile: {
                path: 'vite.config.ts',
                contents: 'export const modules = import.meta.glob("./scripts/*.ts");\n',
            },
            browser: true,
        },
        {
            companion: 'unrelated static import in the browser checkout',
            baseFile: { path: SMOKE_SPEC, contents: 'export { identity } from "../../scripts/e2eServerIdentity";\n' },
            browser: false,
        },
    ])(
        'plans isolated validation commands with companion $companion',
        ({ mixedPath, baseFile, entryHtml, workflowOnly, browser }) => {
            const root = temporaryRoot();
            const source = readFileSync(VALIDATION_WORKFLOW, 'utf8');
            const write = (path: string, contents: string) => {
                mkdirSync(dirname(join(root, path)), { recursive: true });
                writeFileSync(join(root, path), contents);
            };
            write('.gitignore', 'github-output\npr-validation-scope.json\n');
            write(VALIDATION_WORKFLOW, source);
            const snapshot = 'scripts/__tests__/fixtures/health-gate-workflows.snapshot.json';
            write(snapshot, '{}\n');
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            fixturePlaywright(root);
            for (const spec of INVENTORY) {
                fixtureBrowserCase(root, spec);
            }
            write('scripts/e2eServerIdentity.ts', 'export const identity = true;\n');
            if (entryHtml !== undefined) {
                write('index.html', entryHtml);
            }
            if (baseFile !== undefined) {
                const { path, contents } = baseFile;
                mkdirSync(dirname(join(root, path)), { recursive: true });
                appendFileSync(join(root, path), contents);
            }
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('init', '-qb', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Scope test');
            git('add', '.');
            git('commit', '-qm', 'base');
            const base = git('rev-parse', 'HEAD');
            git('switch', '-qc', 'candidate');

            const command = workflowOnly ? 'pnpm run typecheck:electron' : `node scripts/${checker}.ts`;
            const modified = source.replace('run: pnpm typecheck:electron', `run: ${command}`);
            expect(modified).not.toBe(source);
            const expectedPaths = [VALIDATION_WORKFLOW];
            write(VALIDATION_WORKFLOW, modified);
            if (!workflowOnly) {
                const checkerPath = `scripts/${checker}.ts`;
                const specPath = `scripts/__tests__/${checker}.spec.ts`;
                write(checkerPath, 'export const validate = true;\n');
                write(specPath, 'export {};\n');
                write(snapshot, '{"validation":{}}\n');
                expectedPaths.push(checkerPath, specPath, snapshot);
            }
            if (mixedPath !== undefined) {
                appendFileSync(join(root, mixedPath), '// mixed edit\n');
                expectedPaths.push(mixedPath);
            }
            git('add', '.');
            git('commit', '-qm', 'candidate');
            const head = git('rev-parse', 'HEAD');

            git('switch', '-q', 'main');
            write('public/concurrent.txt', 'base-only browser input\n');
            git('add', '.');
            git('commit', '-qm', 'advance base');
            git('merge', '-q', '--no-ff', '-m', 'integrate candidate', 'candidate');
            const changedPaths = git('diff', '--name-only', 'HEAD^1', 'HEAD').split('\n').sort();
            expect(changedPaths).toEqual(expectedPaths.sort());

            const output = join(root, 'github-output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
            expect(plan).toMatchObject({
                profile: 'broad',
                browser,
                browserAi: browser,
                codeql: true,
                lint: { mode: 'full' },
            });
            expect(allSelected(plan)).toEqual(browser ? fullInventory(INVENTORY) : []);
            expect(readFileSync(output, 'utf8')).toContain(
                `profile=broad\nbrowser=${browser}\nbrowser-ai=${browser}\ncodeql=true\n`
            );
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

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
            const plan = (head: string) => {
                writeFileSync(output, '');
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
                });
                expect(result.status, result.stderr).toBe(0);
                const manifest: unknown = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
                if (!manifest || typeof manifest !== 'object' || !('lint' in manifest)) {
                    throw new Error('validation manifest has no lint plan');
                }
                expect(readFileSync(output, 'utf8')).toContain(`lint=${JSON.stringify(manifest.lint)}\n`);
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
                expect(plan(head), `${name} without an integration checkout`).toEqual({ mode: 'full' });
                git('checkout', '-qb', `integration-${name}`, 'main');
                git('merge', '-q', '--no-ff', '-m', name, head);
                const checkout = git('rev-parse', 'HEAD');
                expect(plan(head), name).toEqual(expected.mode === 'full' ? expected : { ...expected, checkout });
            }
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'plans a verified integration from its first parent instead of concurrent main changes',
        () => {
            const root = temporaryRoot();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'scripts'), { recursive: true });
            mkdirSync(join(root, 'src/app'), { recursive: true });
            fixturePlaywright(root);
            appendFileSync(join(root, '.gitignore'), 'github-output\npr-validation-scope.json\n');
            fixtureBrowserCase(root, SMOKE_SPEC);
            fixtureBrowserCase(root, 'tests/e2e/undo.spec.ts');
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
            git('add', '.');
            writePackage(true, '0');
            git('add', '.');
            git('commit', '-q', '-m', 'tooling candidate');
            const head = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 1;\n');
            git('add', '.');
            writePackage(false, '1');
            git('add', '.');
            git('commit', '-q', '-m', 'concurrent product');
            git('merge', '-q', '--no-ff', '-m', 'integration', 'candidate');
            const output = join(root, 'github-output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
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
                const wrongParent = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: { ...process.env, BASE_SHA: base, HEAD_SHA: invalidHead, GITHUB_OUTPUT: output },
                });
                expect(wrongParent.status).toBe(1);
                expect(wrongParent.stderr).toContain('not a two-parent merge of the candidate head');
            }
            const unrelatedBase = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: head, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(unrelatedBase.status).toBe(1);
            expect(unrelatedBase.stderr).toContain('first parent does not descend from the event base');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), '// uncommitted tracked edit\n');
            const dirty = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(dirty.status).toBe(1);
            expect(dirty.stderr).toContain('dirty tracked inputs');
            writeFileSync(join(root, 'scripts/claimTrackerIssue.ts'), 'export const claim = 1;\n');
            fixtureBrowserCase(root, 'tests/e2e/untracked.spec.ts');
            const dirtyInventory = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
            });
            expect(dirtyInventory.status).toBe(1);
            expect(dirtyInventory.stderr).toContain('uncommitted inventory or graph inputs');
            rmSync(join(root, 'tests/e2e/untracked.spec.ts'));
            const firstIntegration = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'product-candidate');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 2;\n');
            git('add', '.');
            git('commit', '-q', '-m', 'candidate product');
            const productHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            mkdirSync(join(root, 'docs'), { recursive: true });
            writeFileSync(join(root, 'docs/next.md'), '# Concurrent documentation\n');
            git('add', '.');
            fixtureBrowserCase(root, 'tests/e2e/concurrent.spec.ts');
            git('add', '.');
            git('commit', '-q', '-m', 'concurrent documentation and inventory');
            git('merge', '-q', '--no-ff', '-m', 'product integration', 'product-candidate');
            const productPlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: firstIntegration, HEAD_SHA: productHead, GITHUB_OUTPUT: output },
            });
            expect(productPlan.status, productPlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: true,
                codeql: true,
                matrix: { include: [{ id: 1, specs: ['tests/e2e/concurrent.spec.ts', 'tests/e2e/undo.spec.ts'] }] },
                reasons: [{ path: 'src/app/bootstrap.ts' }],
            });
            const productIntegration = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'direct-candidate');
            fixtureBrowserCase(root, 'tests/e2e/undo.spec.ts');
            appendFileSync(join(root, 'tests/e2e/undo.spec.ts'), '// direct changed spec\n');
            git('add', '.');
            git('commit', '-q', '-m', 'candidate direct browser spec');
            const directHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 3;\n');
            git('add', '.');
            git('commit', '-q', '-m', 'second concurrent product');
            git('merge', '-q', '--no-ff', '-m', 'direct integration', 'direct-candidate');
            const directPlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: productIntegration, HEAD_SHA: directHead, GITHUB_OUTPUT: output },
            });
            expect(directPlan.status, directPlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: false,
                codeql: true,
                matrix: { include: [{ id: 1, specs: ['tests/e2e/undo.spec.ts'] }] },
                reasons: [{ path: 'tests/e2e/undo.spec.ts', reason: 'changed browser spec' }],
            });
            const tunerSource = 'src/modules/Tuner/presentations/views/TunerPanel.tsx';
            mkdirSync(join(root, 'src/modules/Tuner/presentations/views'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            writeFileSync(join(root, 'public/fixture.js'), 'export const fixture = true;\n');
            writeFileSync(join(root, tunerSource), 'export const panel = 0;\n');
            fixtureBrowserCase(root, 'tests/e2e/tuner.spec.ts');
            writeFileSync(
                join(root, 'tsconfig.json'),
                JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['src/*'] } } })
            );
            writeFileSync(
                join(root, 'scripts/e2eSuiteOwners.json'),
                JSON.stringify({
                    version: 1,
                    owners: ['Tuner'],
                    entries: [{ spec: 'tests/e2e/tuner.spec.ts', owners: ['Tuner'] }],
                })
            );
            git('add', '.');
            git('commit', '-q', '-m', 'graph fixture baseline');
            const graphBase = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'graph-candidate');
            writeFileSync(join(root, tunerSource), 'export const panel = 1;\n');
            git('add', '.');
            git('commit', '-q', '-m', 'candidate tuner');
            const graphHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'docs/next.md'), '# Concurrent documentation again\n');
            git('add', '.');
            writeFileSync(
                join(root, 'scripts/e2eSuiteOwners.json'),
                JSON.stringify({
                    version: 1,
                    owners: ['Tuner', 'Other'],
                    entries: [
                        { spec: 'tests/e2e/tuner.spec.ts', owners: ['Tuner'] },
                        { spec: 'tests/e2e/undo.spec.ts', owners: ['Other'] },
                        { spec: 'tests/e2e/concurrent.spec.ts', owners: ['Other'] },
                    ],
                })
            );
            git('add', '.');
            git('commit', '-q', '-m', 'third concurrent documentation');
            git('merge', '-q', '--no-ff', '-m', 'graph integration', 'graph-candidate');
            const graphPlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: graphBase, HEAD_SHA: graphHead, GITHUB_OUTPUT: output },
            });
            expect(graphPlan.status, graphPlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: false,
                codeql: true,
                reasons: [{ path: tunerSource, reason: 'affected feature owners: Tuner' }],
            });
            expect(allSelected(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')))).toEqual([
                'tests/e2e/tuner.spec.ts',
            ]);
            const graphIntegration = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'rename-candidate');
            git('mv', 'scripts/claimTrackerIssue.ts', 'scripts/reviewRiskPolicy.ts');
            git('commit', '-q', '-m', 'candidate tooling rename');
            const renameHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'docs/next.md'), '# Concurrent rename documentation\n');
            git('add', '.');
            git('commit', '-q', '-m', 'rename concurrent documentation');
            git('merge', '-q', '--no-ff', '-m', 'rename integration', 'rename-candidate');
            const renamePlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: graphIntegration, HEAD_SHA: renameHead, GITHUB_OUTPUT: output },
            });
            expect(renamePlan.status, renamePlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
            const renameIntegration = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'delete-candidate');
            git('rm', 'scripts/reviewRiskPolicy.ts');
            git('commit', '-q', '-m', 'candidate tooling deletion');
            const deleteHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'docs/next.md'), '# Concurrent deletion documentation\n');
            git('add', '.');
            git('commit', '-q', '-m', 'deletion concurrent documentation');
            git('merge', '-q', '--no-ff', '-m', 'deletion integration', 'delete-candidate');
            const deletionPlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: renameIntegration, HEAD_SHA: deleteHead, GITHUB_OUTPUT: output },
            });
            expect(deletionPlan.status, deletionPlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
            const deletionIntegration = git('rev-parse', 'HEAD');
            git('checkout', '-q', '-b', 'conflict-candidate');
            writeFileSync(join(root, 'docs/next.md'), '# Candidate conflict\n');
            git('add', '.');
            git('commit', '-q', '-m', 'candidate conflict');
            const conflictHead = git('rev-parse', 'HEAD');
            git('checkout', '-q', 'main');
            writeFileSync(join(root, 'docs/next.md'), '# Concurrent conflict\n');
            git('add', '.');
            git('commit', '-q', '-m', 'main conflict');
            const conflictMerge = spawnSync('git', ['merge', '--no-ff', 'conflict-candidate'], {
                cwd: root,
                encoding: 'utf8',
            });
            expect(conflictMerge.status).toBe(1);
            writeFileSync(join(root, 'docs/next.md'), '# Resolved conflict\n');
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const app = 4;\n');
            git('add', '.');
            git('commit', '-q', '-m', 'conflict integration with product resolution');
            const conflictPlan = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: deletionIntegration, HEAD_SHA: conflictHead, GITHUB_OUTPUT: output },
            });
            expect(conflictPlan.status, conflictPlan.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: true,
                codeql: true,
                reasons: [{ path: 'docs/next.md' }, { path: 'src/app/bootstrap.ts' }],
            });
            const invalid = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: 'a'.repeat(40), HEAD_SHA: conflictHead, GITHUB_OUTPUT: output },
            });
            expect(invalid.status).toBe(1);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );
    it(
        'narrows a function-body change through a fresh coverage map and keeps the full suite otherwise',
        () => {
            const root = temporaryRoot();
            const mapPath = join(temporaryRoot(), 'e2e-coverage-map.json');
            const feature = 'src/feature/feed.ts';
            const alpha = 'tests/e2e/alpha.spec.ts';
            const beta = 'tests/e2e/beta.spec.ts';
            const gamma = 'tests/e2e/gamma.spec.ts';
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'src/app'), { recursive: true });
            mkdirSync(join(root, 'src/feature'), { recursive: true });
            mkdirSync(join(root, 'public'), { recursive: true });
            fixturePlaywright(root);
            appendFileSync(join(root, '.gitignore'), 'github-output\npr-validation-scope.json\n');
            for (const spec of [SMOKE_SPEC, gamma, alpha, beta]) {
                fixtureBrowserCase(root, spec);
            }
            writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {} }));
            writeFileSync(
                join(root, 'src/app/main.ts'),
                "import { feed } from '../feature/feed';\nexport const app = feed(1);\n"
            );
            const feed =
                'export const LIMIT = 1;\nexport function feed(value: number): number {\n    return value + LIMIT;\n}\n';
            writeFileSync(join(root, feature), feed);
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('init', '-q', '-b', 'main');
            git('config', 'user.email', 'ci@example.invalid');
            git('config', 'user.name', 'Scope test');
            git('add', '.');
            git('commit', '-q', '-m', 'base');
            const base = git('rev-parse', 'HEAD');
            writeFileSync(
                mapPath,
                JSON.stringify({
                    format: 'e2e-coverage-map-v1',
                    commit: base,
                    specs: [alpha, beta, gamma],
                    alwaysSelect: [beta],
                    files: { [feature]: { blob: git('rev-parse', `HEAD:${feature}`), specs: [0] } },
                })
            );
            const plan = (head: string, map: Record<string, string>) => {
                const env: NodeJS.ProcessEnv = {
                    ...process.env,
                    BASE_SHA: base,
                    HEAD_SHA: head,
                    GITHUB_OUTPUT: join(root, 'github-output'),
                    ...map,
                };
                if (!('E2E_COVERAGE_MAP' in map)) {
                    delete env.E2E_COVERAGE_MAP;
                    delete env.E2E_COVERAGE_MAP_CREATED_AT;
                }
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env,
                });
                expect(result.status, result.stderr).toBe(0);
                return JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                    typeof selectValidationPlan
                >;
            };
            const freshMap = { E2E_COVERAGE_MAP: mapPath, E2E_COVERAGE_MAP_CREATED_AT: new Date().toISOString() };
            git('checkout', '-q', '-b', 'body');
            writeFileSync(join(root, feature), feed.replace('value + LIMIT', 'value - LIMIT'));
            git('commit', '-q', '-am', 'body change');
            const bodyHead = git('rev-parse', 'HEAD');
            const narrowed = plan(bodyHead, freshMap);
            expect(allSelected(narrowed)).toEqual([alpha, beta]);
            expect(narrowed).toMatchObject({
                browser: true,
                browserAi: false,
                reasons: [
                    {
                        path: feature,
                        reason: expect.stringContaining('function-body change executed by 1 mapped specs'),
                    },
                ],
            });
            // The fetch step wrote nothing: the configured path is absent.
            const unfetched = plan(bodyHead, {
                E2E_COVERAGE_MAP: `${mapPath}.missing`,
                E2E_COVERAGE_MAP_CREATED_AT: '',
            });
            expect(allSelected(unfetched)).toEqual([alpha, beta, gamma]);
            expect(unfetched.reasons).toEqual([
                { path: feature, reason: expect.stringContaining('no coverage map was retrieved') },
            ]);
            const unconfigured = plan(bodyHead, {});
            expect(allSelected(unconfigured)).toEqual([alpha, beta, gamma]);
            expect(unconfigured.reasons).toEqual([
                {
                    path: feature,
                    reason: 'product, shared, deleted, renamed, or unclassified dependency; full browser coverage',
                },
            ]);
            git('checkout', '-q', 'main');
            git('checkout', '-q', '-b', 'top-level');
            writeFileSync(join(root, feature), feed.replace('LIMIT = 1', 'LIMIT = 2'));
            git('commit', '-q', '-am', 'top-level change');
            const topLevel = plan(git('rev-parse', 'HEAD'), freshMap);
            expect(allSelected(topLevel)).toEqual([alpha, beta, gamma]);
            expect(topLevel.reasons).toEqual([
                {
                    path: feature,
                    reason: expect.stringContaining(`${feature}: change outside a function body at head line 1`),
                },
            ]);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );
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

    it('runs browser verification inside the required PR Gate, never on approval', () => {
        const health = parse(readFileSync('.github/workflows/health-gates.yml', 'utf8'));
        const heavy = parse(readFileSync('.github/workflows/heavy-gates.yml', 'utf8'));
        expect(Object.keys(heavy.on)).toEqual(['workflow_call']);
        expect(health.jobs.gate.needs).toContain('affected');
        expect(health.jobs.gate.needs).toContain('e2e-build');
        expect(health.jobs.affected.needs).toContain('e2e-build');
        expect(heavy.jobs).not.toHaveProperty('e2e-build');
    });

    it('does not start browser or security analysis for documentation', () => {
        expect(selectValidationPlan(['docs/06-testing.md', 'AGENTS.md'], INVENTORY)).toMatchObject({
            profile: 'docs',
            browser: false,
            browserAi: false,
            codeql: false,
            matrix: { include: [] },
        });
    });

    it('treats documentation PNGs as docs while retaining coverage across their boundary', () => {
        const screenshot = 'docs/concrete-pulse.png';
        const paths = ['README.md', screenshot];
        expect(selectValidationPlan(paths, INVENTORY)).toMatchObject({
            profile: 'docs',
            browser: false,
            browserAi: false,
            codeql: false,
            matrix: { include: [] },
        });
        expect(productPathsOf(paths, INVENTORY, false)).toEqual([]);

        const expectFullCoverage = (changed: string[], productPaths: string[], codeql: boolean) => {
            const plan = selectValidationPlan(changed, INVENTORY);
            expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true, codeql });
            expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
            expect(productPathsOf(changed, INVENTORY, false)).toEqual(productPaths);
        };
        for (const path of [
            'public/concrete-pulse.png',
            'docs-lookalike/concrete-pulse.png',
            'concrete-pulse.png',
            'docs/concrete-pulse.svg',
            'docs/concrete-pulse.PNG',
        ]) {
            expectFullCoverage([path], [path], false);
        }
        expectFullCoverage([screenshot, 'src/app/bootstrap.ts'], ['src/app/bootstrap.ts'], true);
        for (const [from, to] of [
            [screenshot, 'public/concrete-pulse.png'],
            ['public/concrete-pulse.png', screenshot],
        ]) {
            const changed = parseChangedPaths(`R100\0${from}\0${to}\0`);
            expectFullCoverage(changed, ['public/concrete-pulse.png'], false);
        }
    });

    it('keeps known review tooling security checked without browser execution', () => {
        expect(
            selectValidationPlan(['scripts/publishReview.ts', 'scripts/__tests__/reviewDossier.spec.ts'], INVENTORY)
        ).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
    });

    it.each(REVIEW_HELPER_STEMS)('admits exact review helper source and matching spec %s', (stem) => {
        for (const path of [`scripts/${stem}.ts`, `scripts/__tests__/${stem}.spec.ts`]) {
            expect(selectValidationPlan([path], INVENTORY)).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
        }
    });

    it('admits only the exact structural-admission helper paths and retains broad fallback for mixed or unknown edits', () => {
        const helperPaths = [
            'scripts/reviewStructuralAdmission.ts',
            'scripts/__tests__/reviewStructuralAdmission.spec.ts',
        ];
        expect(selectValidationPlan(helperPaths, INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
        for (const path of [
            'scripts/reviewStructuralAdmissionFuture.ts',
            'scripts/__tests__/reviewStructuralAdmissionFuture.spec.ts',
        ]) {
            expect(selectValidationPlan([...helperPaths, path], INVENTORY)).toMatchObject({
                ...BROAD_WITHOUT_BROWSER,
                codeql: true,
            });
        }
        const product = selectValidationPlan(
            [...helperPaths, 'src/modules/Arrangement/presentations/views/Timeline.tsx'],
            INVENTORY
        );
        expect(product).toMatchObject({ profile: 'broad', browser: true, browserAi: true, codeql: true });
        expect(allSelected(product)).toEqual(fullInventory(INVENTORY));
    });

    it('keeps the planner, collector helper, and owning spec in the Node tooling suite', () => {
        expect(
            selectValidationPlan(
                [
                    'scripts/prValidationScope.ts',
                    'scripts/prValidationScopeCheckout.ts',
                    'scripts/e2eCollectorInventory.ts',
                    'scripts/__tests__/prValidationScope.spec.ts',
                ],
                INVENTORY
            )
        ).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
    });

    it.each(REVIEW_SPEC_ONLY_STEMS)('admits exact review-only spec %s', (stem) => {
        expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`], INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
        expect(selectValidationPlan([`scripts/${stem}.ts`], INVENTORY).profile).toBe('broad');
    });

    it.each(['recoverDeliveryLock3437', 'recoverPublishReviewLock5008'])(
        'admits terminal-decimal review incident spec %s',
        (stem) => {
            expect(selectValidationPlan([`scripts/__tests__/${stem}.spec.ts`], INVENTORY)).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
            expect(selectValidationPlan([`scripts/${stem}.ts`], INVENTORY).profile).toBe('broad');
        }
    );

    it('keeps the exact seven-path review receipt change out of browser jobs', () => {
        const plan = selectValidationPlan(PR_5158_SCOPE_PATHS, INVENTORY);
        expect(plan).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
        expect(plan.reasons).toEqual(
            PR_5158_SCOPE_PATHS.map((path, index) => ({
                path,
                reason:
                    index < 2
                        ? 'documentation; no browser execution'
                        : 'known review tooling; security/static checks without browser execution',
            }))
        );
    });

    it('admits exact retarget helper paths while their package change retains full browser coverage', () => {
        expect(selectValidationPlan(RETARGET_SCOPE_PATHS, INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
        const plan = selectValidationPlan([...RETARGET_SCOPE_PATHS, 'package.json'], INVENTORY);
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true, codeql: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
    });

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
                writeFileSync(output, '');
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
                });
                expect(result.status, result.stderr).toBe(0);
                const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
                expect(readFileSync(output, 'utf8')).toContain(`profile=${plan.profile}\nbrowser=${plan.browser}\n`);
                return plan;
            };
            const expectRefusal = (base: string, head: string) => {
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, GITHUB_OUTPUT: output },
                });
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('not a two-parent merge of the candidate head');
            };
            const expectBroad = (base: string, head: string) => {
                expect(planAt(base, head)).toMatchObject({
                    profile: 'broad',
                    browser: true,
                    browserAi: true,
                    codeql: true,
                    matrix: { include: [{ id: 1, specs: ['tests/e2e/undo.spec.ts'] }] },
                });
            };

            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            writeFileSync(join(root, '.gitignore'), 'output\npr-validation-scope.json\n');
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            fixturePlaywright(root);
            fixtureBrowserCase(root, SMOKE_SPEC);
            fixtureBrowserCase(root, 'tests/e2e/undo.spec.ts');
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
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
                reasons: expect.arrayContaining([
                    {
                        path: 'package.json',
                        reason: 'known operational script route; security/static checks without browser execution',
                    },
                ]),
            });
            expect(readFileSync(output, 'utf8')).toContain(
                'profile=tooling\nbrowser=false\nbrowser-ai=false\ncodeql=true\nmatrix={"include":[]}\n'
            );
            writePackage(
                packageText({ ...known, surprise: 'node scripts/other.ts' }, { dependencies: { new: '1.0.0' } })
            );
            expect(planAt(base, head).profile).toBe('tooling');
            writePackage(packageText(baseline));
            const removalHead = commit('remove known route');
            expect(planAt(head, removalHead)).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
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
                    mkdirSync(fullPath.slice(0, fullPath.lastIndexOf('/')), { recursive: true });
                    writeFileSync(fullPath, '// mixed change\n');
                }
                const caseHead = commit(testCase.name);
                if (testCase.name === 'malformed JSON') {
                    const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                        cwd: root,
                        encoding: 'utf8',
                        env: { ...process.env, BASE_SHA: caseBase, HEAD_SHA: caseHead, GITHUB_OUTPUT: output },
                    });
                    expect(result.status).toBe(1);
                    expect(result.stderr).toContain('Playwright collection failed');
                    continue;
                }
                if (testCase.name === 'shared mix') {
                    expect(planAt(caseBase, caseHead)).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql: true });
                    continue;
                }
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

    it.each(SHARED_OR_BROWSER_OWNED_SCRIPTS)(
        'keeps shared or browser-owned script %s on broad validation without browser execution',
        (stem) => {
            for (const path of [`scripts/${stem}.ts`, `scripts/__tests__/${stem}.spec.ts`]) {
                expect(selectValidationPlan([path], INVENTORY)).toMatchObject({
                    ...BROAD_WITHOUT_BROWSER,
                    codeql: true,
                });
            }
        }
    );

    it('keeps every resource guard spec and the scripts it reaches off the tooling profile', () => {
        const closure = relativeImportClosure(RESOURCE_GUARD_SPECS);
        expect(closure).toEqual(
            expect.arrayContaining([
                ...RESOURCE_GUARD_SPECS,
                'scripts/resourceGuard.ts',
                'scripts/resourceGuardProcessTree.ts',
                'scripts/resourceGuardStorage.ts',
                'scripts/resourceGuardStorageProcessProof.ts',
                'scripts/pnpmModulesPreflight.ts',
            ])
        );
        expect(closure.every((path) => path.startsWith('scripts/'))).toBe(true);
        const toolingPaths = closure.filter((path) => selectValidationPlan([path], INVENTORY).profile !== 'broad');
        expect(toolingPaths).toEqual([]);
        expect(selectValidationPlan(['scripts/resourceGuardProcessTree.ts'], INVENTORY)).toMatchObject({
            ...BROAD_WITHOUT_BROWSER,
            codeql: true,
        });
        expect(selectValidationPlan(['scripts/resourceGuardStorageProcessProof.ts'], INVENTORY)).toMatchObject({
            ...BROAD_WITHOUT_BROWSER,
            codeql: true,
        });
    });

    it.each([
        'scripts/reviewPublicationFuture.ts',
        'scripts/__tests__/agentDeliveryScriptsLookalike.spec.ts',
        'scripts/__tests__/recoverPublishReviewLock5008Extra.spec.ts',
        'scripts/recoverPublishReviewLock5008.ts',
        'scripts/nested/reviewPublicationBinding.ts',
        'scripts/__tests__/nested/reviewPublicationBinding.spec.ts',
    ])('keeps unclassified lookalike or nested script %s on broad validation without browser execution', (path) => {
        expect(selectValidationPlan([path], INVENTORY)).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql: true });
    });

    it('keeps known review tooling and guidance in the tooling scope', () => {
        const plan = selectValidationPlan(REVIEW_GUIDANCE_PATHS, INVENTORY);
        expect(plan).toMatchObject({ profile: 'tooling', browser: false, browserAi: false, codeql: true });
        expect(plan.matrix.include).toEqual([]);
        expect(plan.reasons.map(({ path }) => path)).toEqual(REVIEW_GUIDANCE_PATHS);
    });

    it('keeps review preparation and delivery tooling in tooling scope', () => {
        const plan = selectValidationPlan(REVIEW_DELIVERY_PATHS, INVENTORY);
        expect(plan).toMatchObject({ profile: 'tooling', browser: false, browserAi: false, codeql: true });
        expect(plan.matrix.include).toEqual([]);
        expect(plan.reasons.map(({ path }) => path)).toEqual(REVIEW_DELIVERY_PATHS);
    });

    it.each(['cleanupLanes', 'installCleanupLanes', 'laneActivity'])(
        'selects cleanup tooling and its exact spec for %s',
        (name) => {
            for (const path of [`scripts/${name}.ts`, `scripts/__tests__/${name}.spec.ts`]) {
                expect(selectValidationPlan([path], INVENTORY)).toMatchObject({
                    profile: 'tooling',
                    browser: false,
                    codeql: true,
                });
            }
        }
    );

    it.each(NEW_REVIEW_TOOLING_PATHS)('recognizes added review tooling path %s', (path) => {
        expect(selectValidationPlan([path], INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
    });

    it.each([...RELEASE_METADATA, ...REVIEW_REPAIR_TOOLING])(
        'keeps known non-browser source %s in tooling scope',
        (path) => {
            expect(selectValidationPlan([path], INVENTORY)).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: path.endsWith('.ts'),
                matrix: { include: [] },
            });
        }
    );

    it('keeps release metadata and review helpers narrow together, with CodeQL for TypeScript', () => {
        expect(selectValidationPlan(RELEASE_METADATA, INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: false,
            matrix: { include: [] },
        });
        expect(selectValidationPlan([...RELEASE_METADATA, 'scripts/prepareReview.ts'], INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
        expect(selectValidationPlan([...RELEASE_METADATA, ...REVIEW_REPAIR_TOOLING], INVENTORY)).toMatchObject({
            profile: 'tooling',
            browser: false,
            browserAi: false,
            codeql: true,
            matrix: { include: [] },
        });
    });

    it('preserves unknown release and WASM, product, and config fallback when metadata changes', () => {
        for (const path of ['release/new-release-metadata.json', 'release/wasm-artifacts.json']) {
            expect(selectValidationPlan([...RELEASE_METADATA, path], INVENTORY)).toMatchObject(BROAD_WITHOUT_BROWSER);
        }
        for (const path of ['public/wasm/manifest.json', 'src/app/bootstrap.ts', 'vite.config.ts', 'package.json']) {
            const plan = selectValidationPlan([...RELEASE_METADATA, path], INVENTORY);
            expect(plan).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: true,
            });
            expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        }
        const direct = selectValidationPlan([...RELEASE_METADATA, 'tests/e2e/undo.spec.ts'], INVENTORY);
        expect(direct).toMatchObject({
            profile: 'broad',
            browser: true,
            browserAi: false,
        });
        expect(allSelected(direct)).toEqual(['tests/e2e/undo.spec.ts']);
    });

    it(
        'plans immutable Node-only review changes without browser jobs, but widens mixed product and config changes',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            fixturePlaywright(root);
            fixtureBrowserCase(root, SMOKE_SPEC);
            fixtureBrowserCase(root, 'tests/e2e/undo.spec.ts');
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', 'tests/e2e']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            const metadataPaths = RELEASE_METADATA;
            for (const path of metadataPaths) {
                mkdirSync(join(root, 'release'), { recursive: true });
                writeFileSync(join(root, path), '{}\n');
            }
            git(['add', ...metadataPaths]);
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
                const plan: unknown = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
                return plan;
            };
            expect(planAt(base)).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: false,
                matrix: { include: [] },
                reasons: [...metadataPaths].sort().map((path) => ({
                    path,
                    reason: 'known review tooling; security/static checks without browser execution',
                })),
            });
            const nodePaths = ['scripts/prepareReview.ts', ...REVIEW_REPAIR_TOOLING];
            for (const path of nodePaths) {
                mkdirSync(join(root, path.slice(0, path.lastIndexOf('/'))), { recursive: true });
                writeFileSync(join(root, path), path.endsWith('.json') ? '{}\n' : 'export const fixture = true;\n');
            }
            git(['add', ...nodePaths]);
            git(['commit', '--quiet', '-m', 'Node-only review tooling']);
            const tooling = planAt(base);
            expect(tooling).toMatchObject({
                profile: 'tooling',
                browser: false,
                browserAi: false,
                codeql: true,
                matrix: { include: [] },
            });
            expect(tooling).toMatchObject({
                reasons: [...metadataPaths, ...nodePaths].sort().map((path) => ({
                    path,
                    reason: 'known review tooling; security/static checks without browser execution',
                })),
            });
            expect(readFileSync(output, 'utf8')).toContain(
                'profile=tooling\nbrowser=false\nbrowser-ai=false\ncodeql=true\n'
            );
            mkdirSync(join(root, 'src/app'), { recursive: true });
            writeFileSync(join(root, 'src/app/bootstrap.ts'), '// product fixture\n');
            writeFileSync(join(root, 'vite.config.ts'), '// config fixture\n');
            git(['add', 'src/app/bootstrap.ts', 'vite.config.ts']);
            git(['commit', '--quiet', '-m', 'mixed product and config']);
            const broad = planAt(base);
            expect(broad).toMatchObject({ profile: 'broad', browser: true, browserAi: true, codeql: true });
            expect(broad).toMatchObject({ matrix: { include: [{ id: 1, specs: ['tests/e2e/undo.spec.ts'] }] } });
            const broadHead = git(['rev-parse', 'HEAD']);
            const unknown = 'scripts/newBuildStep.ts';
            writeFileSync(join(root, unknown), 'export const fixture = true;\n');
            git(['add', unknown]);
            git(['commit', '--quiet', '-m', 'unknown module']);
            expect(planAt(broadHead)).toMatchObject(BROAD_WITHOUT_BROWSER);
            const unknownHead = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'scripts/e2eServerIdentity.ts'), 'export const fixture = true;\n');
            git(['add', 'scripts/e2eServerIdentity.ts']);
            git(['commit', '--quiet', '-m', 'browser-owned script helper']);
            expect(planAt(unknownHead)).toMatchObject(BROAD_WITHOUT_BROWSER);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it('uses broad scope for mixed, unknown, and build paths', () => {
        for (const path of ['src/app/bootstrap.ts', 'package.json']) {
            expect(selectValidationPlan([...REVIEW_GUIDANCE_PATHS, path], INVENTORY)).toMatchObject({
                profile: 'broad',
                browser: true,
                browserAi: true,
            });
        }
        for (const path of ['scripts/newBuildStep.ts', 'scripts/semanticReview/newBuildStep.ts']) {
            expect(selectValidationPlan([...REVIEW_GUIDANCE_PATHS, path], INVENTORY)).toMatchObject(
                BROAD_WITHOUT_BROWSER
            );
        }
    });

    it('keeps mixed product, unknown, and lookalike paths broad', () => {
        expect(selectValidationPlan([...REVIEW_DELIVERY_PATHS, 'src/app/bootstrap.ts'], INVENTORY)).toMatchObject({
            profile: 'broad',
            browser: true,
            browserAi: true,
            codeql: true,
        });
        for (const path of [
            'scripts/newBuildStep.ts',
            'scripts/agentDeliveryScriptsLookalike.ts',
            'scripts/__tests__/agentDeliveryScriptsLookalike.spec.ts',
        ]) {
            expect(selectValidationPlan([...REVIEW_DELIVERY_PATHS, path], INVENTORY)).toMatchObject({
                ...BROAD_WITHOUT_BROWSER,
                codeql: true,
            });
        }
    });

    it('keeps either side of a rename or deletion in the classification', () => {
        const renamedToUnknown = parseChangedPaths('R100\0scripts/prepareReviewEntry.ts\0scripts/newBuildStep.ts\0');
        const renamedFromUnknown = parseChangedPaths('R100\0scripts/newBuildStep.ts\0scripts/prepareReviewEntry.ts\0');
        expect(selectValidationPlan(renamedToUnknown, INVENTORY).profile).toBe('broad');
        expect(selectValidationPlan(renamedFromUnknown, INVENTORY).profile).toBe('broad');
        const reviewToolRenamedToUnknown = parseChangedPaths(
            'R100\0scripts/reviewRiskPolicy.ts\0scripts/newBuildStep.ts\0'
        );
        const reviewToolRenamedFromUnknown = parseChangedPaths(
            'R100\0scripts/newBuildStep.ts\0scripts/reviewRiskPolicy.ts\0'
        );
        expect(selectValidationPlan(reviewToolRenamedToUnknown, INVENTORY).profile).toBe('broad');
        expect(selectValidationPlan(reviewToolRenamedFromUnknown, INVENTORY).profile).toBe('broad');
        const metadataRenamedToUnknown = parseChangedPaths(
            'R100\0release/open-source-inventory.json\0release/future.json\0'
        );
        const metadataRenamedFromUnknown = parseChangedPaths(
            'R100\0release/future.json\0release/open-source-inventory.json\0'
        );
        expect(selectValidationPlan(metadataRenamedToUnknown, INVENTORY).profile).toBe('broad');
        expect(selectValidationPlan(metadataRenamedFromUnknown, INVENTORY).profile).toBe('broad');
        expect(selectValidationPlan(parseChangedPaths('D\0scripts/prepareReviewEntry.ts\0'), INVENTORY).profile).toBe(
            'tooling'
        );
    });

    it.each([TUNER, EXPORT])('widens product presentation %s to every browser proof', (path) => {
        const familySpecs = readdirSync('tests/e2e')
            .filter((name) => /^(?:tuner|export).*\.spec\.tsx?$/.test(name))
            .map((name) => `tests/e2e/${name}`);
        const inventory = [
            SMOKE_SPEC,
            ...familySpecs,
            'tests/e2e/browserDisplayScale.spec.ts',
            'tests/e2e/undo.spec.ts',
        ];
        const plan = selectValidationPlan([path], inventory);
        expect(plan.browser).toBe(true);
        expect(plan.browserAi).toBe(true);
        expect(allSelected(plan)).toEqual(fullInventory(inventory));
        expect(allSelected(plan)).toContain('tests/e2e/browserDisplayScale.spec.ts');
    });

    it.each([
        PREFERENCES,
        GENERAL_PREFERENCES,
        MIDI_PREFERENCES,
        'src/modules/Preferences/presentations/views/ShortcutsSection.tsx',
        'src/modules/Preferences/presentations/views/preferences/LayoutSection.tsx',
        'src/modules/Preferences/presentations/components/CaptureKeyButton.tsx',
    ])('widens former preference mapping %s to the complete browser inventory', (path) => {
        const inventory = [...INVENTORY, ...PREFERENCE_SPECS];
        const plan = selectValidationPlan([path], inventory);
        expect(allSelected(plan)).toEqual(fullInventory(inventory));
        expect(plan.browserAi).toBe(true);
    });

    it('widens preference producers and omitted sections', () => {
        const inventory = [...INVENTORY, ...PREFERENCE_SPECS];
        for (const path of [
            'src/modules/Preferences/stores/preferencesStore.ts',
            'src/modules/Preferences/presentations/views/preferences/AiSection.tsx',
        ]) {
            expect(allSelected(selectValidationPlan([path], inventory))).toEqual(fullInventory(inventory));
        }
    });

    it('selects the auto-save interval persistence proof for General preferences', () => {
        const inventory = [...INVENTORY, ...PREFERENCE_SPECS];
        expect(allSelected(selectValidationPlan([GENERAL_PREFERENCES], inventory))).toContain(AUTO_SAVE_INTERVAL_SPEC);
    });

    it('selects the existing UI Scale and MIDI velocity keyboard proofs for their preference sections', () => {
        const inventory = [...INVENTORY, ...PREFERENCE_SPECS];
        expect(allSelected(selectValidationPlan([PREFERENCES], inventory))).toContain(UI_SCALE_KEYBOARD_SPEC);
        expect(allSelected(selectValidationPlan([MIDI_PREFERENCES], inventory))).toContain(MIDI_VELOCITY_KEYBOARD_SPEC);
    });

    it.each([
        MIXER,
        EXPANDED_MIXER,
        MASTER_MIXER,
        'src/modules/MixerConsole/presentations/views/Mixer/SendsSection.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/MixerPopupMenu.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/MixerLevelReadout.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/MixHealthDialog.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/MidiFxSection.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/IOSection.tsx',
        'src/modules/MixerConsole/presentations/views/Mixer/DeviceChainSection.tsx',
        TRANSPORT,
    ])('widens former mixer or transport mapping %s to every browser proof and hardware', (path) => {
        const inventory = [...INVENTORY, ...MIXER_SPECS_FOR_CONTROLS, ...TRANSPORT_SPECS_FOR_CONTROLS];
        const plan = selectValidationPlan([path], inventory);
        expect(allSelected(plan)).toEqual(fullInventory(inventory));
        expect(plan.browserAi).toBe(true);
    });

    it('selects the Solo Safe and master-gain witnesses for the mixer controls that own them', () => {
        const inventory = [...INVENTORY, ...MIXER_SPECS_FOR_CONTROLS];
        expect(allSelected(selectValidationPlan([EXPANDED_MIXER], inventory))).toContain(SOLO_SAFE_SPEC);
        for (const witness of MASTER_GAIN_SPECS) {
            expect(allSelected(selectValidationPlan([MASTER_MIXER], inventory))).toContain(witness);
        }
    });

    it('selects the metronome-volume and simultaneous punch/count-in witnesses for transport controls', () => {
        const inventory = [...INVENTORY, ...TRANSPORT_SPECS_FOR_CONTROLS];
        const selected = allSelected(selectValidationPlan([TRANSPORT], inventory));
        expect(selected).toContain(METRONOME_VOLUME_SPEC);
        expect(selected).toContain(COUNT_IN_CYCLE_SPEC);
    });

    it.each([
        'src/modules/Preferences/presentations/views/PreferencesDialog.tsx',
        'src/modules/Preferences/presentations/views/preferencesShared.tsx',
        'src/modules/WorkspaceShell/presentations/views/TransportBar.tsx',
    ])('widens cross-feature presentation shell %s to every browser proof', (path) => {
        const inventory = [
            ...INVENTORY,
            ...PREFERENCE_SPECS,
            ...MIXER_SPECS_FOR_CONTROLS,
            ...TRANSPORT_SPECS_FOR_CONTROLS,
        ];
        const plan = selectValidationPlan([path], inventory);
        expect(allSelected(plan)).toEqual(
            Array.from(new Set(inventory))
                .filter((spec) => spec !== SMOKE_SPEC)
                .sort()
        );
        expect(plan.browserAi).toBe(true);
    });

    it.each([
        'src/app/bootstrap.ts',
        'src/modules/Unknown/reader.ts',
        'src/modules/Tuner/stores/tunerStore.ts',
        'tests/e2e/e2eUtils.ts',
        'package.json',
        'pnpm-lock.yaml',
        'playwright.config.ts',
        'vite.config.ts',
    ])('widens unknown/shared dependency %s to all browser proofs and hardware', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(allSelected(plan)).toEqual(INVENTORY.filter((spec) => spec !== SMOKE_SPEC).sort());
        expect(plan).toMatchObject({ browser: true, browserAi: true, codeql: true });
    });

    it('runs a changed spec directly without accidentally matching neighboring names', () => {
        const plan = selectValidationPlan(['tests/e2e/undo.spec.ts'], INVENTORY);
        expect(allSelected(plan)).toEqual(['tests/e2e/undo.spec.ts']);
        expect(plan.browser).toBe(true);
        const tsx = 'tests/e2e/editor.spec.tsx';
        expect(allSelected(selectValidationPlan([tsx], [...INVENTORY, tsx]))).toEqual([tsx]);
    });

    it.each([
        'tests/e2e/editor.test.ts',
        'tests/e2e/editor.test.tsx',
        'tests/e2e/editor.spec.js',
        'tests/e2e/editor.test.mjs',
        'tests/e2e/editor.spec.cts',
        'tests/e2e/editor.test.mtsx',
        'tests/e2e/nested/editor.spec.tsx',
        'tests/e2e/nested/fourth.TEST.ts',
    ])('selects a changed Playwright filename %s directly', (spec) => {
        const inventory = [...INVENTORY, spec];
        const plan = selectValidationPlan([spec], inventory);
        expect(allSelected(plan)).toEqual([spec]);
        expect(plan.browserAi).toBe(spec.startsWith('tests/e2e/browserAi'));
    });

    it('includes every admitted filename in broad browser coverage once', () => {
        const additional = ['tests/e2e/alpha.test.ts', 'tests/e2e/nested/beta.spec.tsx', 'tests/e2e/gamma.test.mjs'];
        const inventory = [...INVENTORY, ...additional, 'tests/e2e/alpha.test.ts'];
        expect(allSelected(selectValidationPlan(['src/app/bootstrap.ts'], inventory))).toEqual(
            fullInventory(inventory)
        );
    });

    it('falls back to full coverage for a changed uppercase extension', () => {
        const path = 'tests/e2e/rejected.Spec.MJS';
        expect(() => selectValidationPlan(['src/app/bootstrap.ts'], [...INVENTORY, path])).toThrow(
            'Invalid E2E inventory'
        );
        const plan = selectValidationPlan([path], INVENTORY);
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        expect(plan.reasons).toContainEqual({
            path,
            reason: 'product, shared, deleted, renamed, or unclassified dependency; full browser coverage',
        });
    });

    it.each([
        'tests/e2e/__tests__/nested.test.ts',
        'tests/e2e/nested/__tests__/case.spec.ts',
        'tests/e2e/__TESTS__/ignored.test.ts',
        'tests/e2e/nested/node_modules/dependency.test.ts',
        'tests/e2e/helper.ts',
        'tests/e2e/case.spec.ts.bak',
        'tests/other/case.test.ts',
        'tests/e2e/../outside.test.ts',
    ])('rejects a path Playwright does not collect: %s', (path) => {
        expect(() => selectValidationPlan(['src/app/bootstrap.ts'], [...INVENTORY, path])).toThrow(
            'Invalid E2E inventory'
        );
        expect(allSelected(selectValidationPlan([path], INVENTORY))).toEqual(fullInventory(INVENTORY));
    });

    it(
        'plans direct default-named tests and carries the same inventory into broad coverage',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(root, 'tests/e2e/nested/__tests__'), { recursive: true });
            mkdirSync(join(root, 'tests/e2e/__TESTS__'), { recursive: true });
            fixturePlaywright(root);
            fixtureBrowserCase(root, SMOKE_SPEC);
            writeFileSync(join(root, 'tests/e2e/nested/__tests__/excluded.test.ts'), '// excluded fixture\n');
            writeFileSync(join(root, 'tests/e2e/__TESTS__/ignored.test.ts'), '// excluded fixture\n');
            mkdirSync(join(root, 'tests/e2e/fake.spec.ts'));
            writeFileSync(join(root, 'tests/e2e/rejected.Spec.MJS'), '// Playwright does not collect this extension\n');
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            const added = [
                'tests/e2e/new-default.test.ts',
                'tests/e2e/another.spec.js',
                'tests/e2e/nested/third.test.mtsx',
                'tests/e2e/nested/fourth.TEST.ts',
            ];
            for (const spec of added) {
                fixtureBrowserCase(root, spec);
            }
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'add Playwright test']);
            const output = join(root, 'output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: git(['rev-parse', 'HEAD']), GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
            expect(allSelected(plan)).toEqual(added.sort());
            expect(plan.reasons).toEqual([
                { path: 'tests/e2e/another.spec.js', reason: 'changed browser spec' },
                { path: 'tests/e2e/nested/fourth.TEST.ts', reason: 'changed browser spec' },
                { path: 'tests/e2e/nested/third.test.mtsx', reason: 'changed browser spec' },
                { path: 'tests/e2e/new-default.test.ts', reason: 'changed browser spec' },
            ]);
            mkdirSync(join(root, 'src/app'), { recursive: true });
            writeFileSync(join(root, 'src/app/bootstrap.ts'), '// product change\n');
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'change product']);
            const broad = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: git(['rev-parse', 'HEAD']), GITHUB_OUTPUT: output },
            });
            expect(broad.status, broad.stderr).toBe(0);
            expect(allSelected(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')))).toEqual(
                added
            );
            const broadHead = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'tests/e2e/new-rejected.Spec.MJS'), '// excluded extension change\n');
            git(['add', 'tests/e2e/new-rejected.Spec.MJS']);
            git(['commit', '--quiet', '-m', 'add excluded extension']);
            const fallback = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    BASE_SHA: broadHead,
                    HEAD_SHA: git(['rev-parse', 'HEAD']),
                    GITHUB_OUTPUT: output,
                },
            });
            expect(fallback.status, fallback.stderr).toBe(0);
            const fallbackPlan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
            expect(allSelected(fallbackPlan)).toEqual(added);
            expect(fallbackPlan.reasons).toEqual([
                {
                    path: 'tests/e2e/new-rejected.Spec.MJS',
                    reason: 'product, shared, deleted, renamed, or unclassified dependency; full browser coverage',
                },
            ]);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it('widens deleted tests and both sides of a move outside a known mapping', () => {
        const paths = parseChangedPaths(
            `R100\0${TUNER}\0src/components/TunerPanel.tsx\0D\0tests/e2e/deleted.spec.ts\0`
        );
        expect(paths).toEqual([TUNER, 'src/components/TunerPanel.tsx', 'tests/e2e/deleted.spec.ts'].sort());
        expect(allSelected(selectValidationPlan(paths, INVENTORY))).toEqual(
            INVENTORY.filter((spec) => spec !== SMOKE_SPEC).sort()
        );
    });

    it('rejects empty full coverage and missing smoke instead of reducing coverage', () => {
        expect(() => selectValidationPlan([TUNER], [SMOKE_SPEC])).toThrow('Full browser coverage has no specs');
        expect(() => selectValidationPlan(['src/app/bootstrap.ts'], TUNER_SPECS)).toThrow(
            'Required smoke spec is missing'
        );
    });

    it('rejects malformed diff records instead of treating them as no changes', () => {
        expect(() => parseChangedPaths('')).toThrow('empty');
        expect(() => parseChangedPaths('M\0src/app.ts')).toThrow('NUL terminated');
        expect(() => parseChangedPaths('R100\0old\0')).toThrow('Invalid changed path');
        expect(() => parseChangedPaths('X\0unknown\0')).toThrow('Unsupported diff status');
        expect(() => parseChangedPaths('M\0../outside\0')).toThrow('Invalid changed path');
    });

    it('reserves CodeQL for executable JS/TS and security configuration', () => {
        expect(selectValidationPlan(['src/assets/texture.png'], INVENTORY).codeql).toBe(false);
        expect(selectValidationPlan(['src/styles/transport.css'], INVENTORY).codeql).toBe(false);
        expect(selectValidationPlan(['crates/audio/src/lib.rs'], INVENTORY).codeql).toBe(false);
        expect(selectValidationPlan(['.github/workflows/health-gates.yml'], INVENTORY).codeql).toBe(true);
        expect(selectValidationPlan(['src/app/bootstrap.ts'], INVENTORY).codeql).toBe(true);
    });

    it('partitions a wide selection once per file into at most twelve nonempty groups', () => {
        const specs = Array.from({ length: 200 }, (_, index) => `tests/e2e/case${index}.spec.ts`);
        const plan = selectValidationPlan(['src/app/bootstrap.ts'], [SMOKE_SPEC, ...specs]);
        expect(plan.matrix.include).toHaveLength(12);
        expect(allSelected(plan)).toEqual(specs.sort());
        expect(plan.matrix.include.every((group) => group.specs.length > 0)).toBe(true);
    });

    it('refuses empty, duplicated, missing and escaping spec arguments', () => {
        for (const value of [
            null,
            [],
            [TUNER],
            ['tests/e2e/missing.spec.ts'],
            ['tests/e2e/../outside.spec.ts'],
            ['tests/e2e/missing.test.ts'],
            ['tests/e2e/__tests__/nested.test.ts'],
            ['tests/e2e/case.spec.ts.bak'],
            [SMOKE_SPEC, SMOKE_SPEC],
        ]) {
            expect(() => selectedSpecArguments(value, process.cwd())).toThrow();
        }
    });

    it('accepts regular default-named files and rejects a directory with a matching suffix', () => {
        const root = temporaryRoot();
        const spec = 'tests/e2e/nested/a[1]+.test.mjs';
        const directory = 'tests/e2e/fake.spec.ts';
        mkdirSync(join(root, 'tests/e2e/nested'), { recursive: true });
        mkdirSync(join(root, directory));
        writeFileSync(join(root, spec), '');
        const [argument] = selectedSpecArguments([spec], root);
        if (argument === undefined) {
            throw new Error('Expected a Playwright file argument');
        }
        expect(new RegExp(argument).test(join(root, spec))).toBe(true);
        expect(new RegExp(argument).test(join(root, 'tests/e2e/nested/a111x.test.mjs'))).toBe(false);
        expect(() => selectedSpecArguments([directory], root)).toThrow('invalid or missing');
    });

    it('accepts a mixed-case Playwright filename as a literal selected argument', () => {
        const root = temporaryRoot();
        const spec = 'tests/e2e/nested/a[1]+.TEST.ts';
        mkdirSync(join(root, 'tests/e2e/nested'), { recursive: true });
        writeFileSync(join(root, spec), '');
        const argument = selectedSpecArguments([spec], root).at(0);
        if (argument === undefined) {
            throw new Error('Expected a Playwright file argument');
        }
        expect(new RegExp(argument).test(join(root, spec))).toBe(true);
        expect(new RegExp(argument).test(join(root, 'tests/e2e/nested/a111.TEST.ts'))).toBe(false);
    });

    it('rejects an existing file whose extension is uppercase', () => {
        const root = temporaryRoot();
        const spec = 'tests/e2e/rejected.Spec.MJS';
        mkdirSync(join(root, 'tests/e2e'), { recursive: true });
        writeFileSync(join(root, spec), '');
        expect(() => selectedSpecArguments([spec], root)).toThrow(`Selected E2E spec is invalid or missing: ${spec}`);
    });

    it('anchors literal arguments so regex metacharacters cannot broaden selected files', () => {
        const root = temporaryRoot();
        mkdirSync(join(root, 'tests/e2e'), { recursive: true });
        const spec = 'tests/e2e/a[1]+.spec.ts';
        writeFileSync(join(root, spec), '');
        const argument = selectedSpecArguments([spec], root).at(0);
        if (argument === undefined) {
            throw new Error('Expected a Playwright file argument');
        }
        const regex = new RegExp(argument);
        expect(regex.test(join(root, spec))).toBe(true);
        expect(regex.test(join(root, 'tests/e2e/a111xspec.ts'))).toBe(false);
        expect(regex.test(`${join(root, spec)}extra`)).toBe(false);
    });

    it(
        'propagates a selected browser process failure without shell evaluation',
        () => {
            const root = temporaryRoot();
            const bin = join(root, 'pnpm');
            const argsFile = join(root, 'args.json');
            writeFileSync(
                bin,
                `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.ARGUMENTS_FILE, JSON.stringify(process.argv.slice(2)));process.exit(43);\n`,
                { mode: 0o755 }
            );
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'run'], {
                env: {
                    ...process.env,
                    PATH: `${root}:${process.env.PATH}`,
                    E2E_SPECS: JSON.stringify([SMOKE_SPEC]),
                    ARGUMENTS_FILE: argsFile,
                },
                encoding: 'utf8',
            });
            expect(result.status, result.stderr).toBe(43);
            expect(JSON.parse(readFileSync(argsFile, 'utf8'))).toEqual([
                'test:e2e',
                ...selectedSpecArguments([SMOKE_SPEC], process.cwd()),
                '--retries=0',
                '--reporter=blob',
            ]);
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'builds the manifest from immutable Git refs and includes rename source and destination',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            fixturePlaywright(root);
            for (const spec of INVENTORY) {
                fixtureBrowserCase(root, spec);
            }
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            git(['mv', 'tests/e2e/undo.spec.ts', 'tests/e2e/renamed.spec.ts']);
            git(['commit', '--quiet', '-m', 'rename']);
            const output = join(root, 'output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: git(['rev-parse', 'HEAD']), GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            const plan = JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'));
            expect(plan.reasons.map((entry: { path: string }) => entry.path)).toEqual([
                'tests/e2e/renamed.spec.ts',
                'tests/e2e/undo.spec.ts',
            ]);
            expect(plan.browserAi).toBe(true);
            expect(readFileSync(output, 'utf8')).toContain('browser=true\n');
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it(
        'does not load unavailable Playwright for a browser-free plan',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'scripts'), { recursive: true });
            writeFileSync(join(root, SMOKE_SPEC), '// deliberately has no case\n');
            writeFileSync(join(root, 'playwright.config.mjs'), "throw new Error('poison config loaded');\n");
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'scripts/prValidationScope.ts'), 'export const changed = true;\n');
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'change planner']);
            const output = join(root, 'output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: git(['rev-parse', 'HEAD']), GITHUB_OUTPUT: output },
            });
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                browser: false,
            });
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );

    it.each([
        {
            name: 'matching configured cases',
            config: "testMatch: '**/*.spec.ts'",
            extra: false,
            cases: true,
            passes: true,
        },
        {
            name: 'matching cases repeated across projects',
            config: "testMatch: '**/*.spec.ts', projects: [{ name: 'first' }, { name: 'second' }]",
            extra: false,
            cases: true,
            passes: true,
        },
        {
            name: 'configured testMatch omits a planned spec',
            config: "testMatch: '**/smoke.spec.ts'",
            extra: false,
            cases: true,
            passes: false,
            diagnostic: 'absent=["tests/e2e/undo.spec.ts"]',
        },
        {
            name: 'configured testIgnore omits a planned spec',
            config: "testMatch: '**/*.spec.ts', testIgnore: '**/undo.spec.ts'",
            extra: false,
            cases: true,
            passes: false,
            diagnostic: 'absent=["tests/e2e/undo.spec.ts"]',
        },
        {
            name: 'configured testMatch admits an unplanned case',
            config: "testMatch: '**/*.ts'",
            extra: true,
            cases: true,
            passes: false,
            diagnostic: 'extra=["tests/e2e/bonus.ts"]',
        },
        {
            name: 'zero collected cases',
            config: "testMatch: '**/*.spec.ts'",
            extra: false,
            cases: false,
            passes: false,
            diagnostic: 'Playwright collection failed',
        },
    ])(
        '$name is admitted only when the real collector agrees',
        ({ config, extra, cases, passes, diagnostic }) => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            mkdirSync(join(root, 'tests/e2e'), { recursive: true });
            mkdirSync(join(root, 'src/app'), { recursive: true });
            fixturePlaywright(root);
            writeFileSync(
                join(root, 'playwright.config.mjs'),
                `export default { testDir: './tests/e2e', ${config} };\n`
            );
            for (const spec of [SMOKE_SPEC, 'tests/e2e/undo.spec.ts']) {
                if (cases) {
                    fixtureBrowserCase(root, spec);
                } else {
                    writeFileSync(join(root, spec), '// no Playwright cases\n');
                }
            }
            if (extra) {
                fixtureBrowserCase(root, 'tests/e2e/bonus.ts');
            }
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const version = 1;\n');
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'base']);
            const base = git(['rev-parse', 'HEAD']);
            writeFileSync(join(root, 'src/app/bootstrap.ts'), 'export const version = 2;\n');
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'change product']);
            const output = join(root, 'output');
            const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                cwd: root,
                encoding: 'utf8',
                env: { ...process.env, BASE_SHA: base, HEAD_SHA: git(['rev-parse', 'HEAD']), GITHUB_OUTPUT: output },
            });
            expect(result.status === 0, result.stderr).toBe(passes);
            if (passes) {
                expect(JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8'))).toMatchObject({
                    browser: true,
                });
                expect(readFileSync(output, 'utf8')).toContain('browser=true\n');
            } else {
                expect(result.stderr).toContain(diagnostic);
                expect(() => readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')).toThrow();
                expect(() => readFileSync(output, 'utf8')).toThrow();
            }
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );
});

describe('repository tooling selects no browser suite', () => {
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
    ])('keeps %s on broad non-browser validation', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject(BROAD_WITHOUT_BROWSER);
        expect(plan.reasons).toEqual([
            { path, reason: 'repository tooling; broad non-browser validation without browser execution' },
        ]);
    });

    it('keeps both sides of the CJS config move on broad non-browser validation', () => {
        const oldPath = '.dependency-cruiser.types.cjs';
        const newPath = 'scripts/boundaries/dependency-cruiser.types.cjs';
        for (const paths of [[oldPath], [newPath], parseChangedPaths(`R100\0${oldPath}\0${newPath}\0`)]) {
            expect(selectValidationPlan(paths, INVENTORY)).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql: true });
        }
    });

    it('keeps a deleted scripts file browser-free and either product side of a rename selected', () => {
        expect(selectValidationPlan(parseChangedPaths('D\0scripts/oldBuildStep.ts\0'), INVENTORY)).toMatchObject(
            BROAD_WITHOUT_BROWSER
        );
        for (const diff of [
            'R100\0src/app/bootstrap.ts\0scripts/bootstrap.ts\0',
            'R100\0scripts/bootstrap.ts\0src/app/bootstrap.ts\0',
        ]) {
            const plan = selectValidationPlan(parseChangedPaths(diff), INVENTORY);
            expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
            expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        }
    });

    it.each([
        ['.gitleaksignore', false],
        ['.gitleaks.toml', true],
    ] as const)('preserves broad validation and CodeQL selection for %s', (path, codeql) => {
        expect(selectValidationPlan([path], INVENTORY)).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql });
        expect(productPathsOf([path], INVENTORY, false)).toEqual([]);
    });

    it.each(['.gitleaksignore.bak', '.gitleaks.toml.bak', 'config/.gitleaksignore', 'config/.gitleaks.toml'])(
        'retains full browser coverage for unrecognized scanner path %s',
        (path) => {
            const plan = selectValidationPlan([path], INVENTORY);
            expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
            expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
            expect(productPathsOf([path], INVENTORY, false)).toEqual([path]);
        }
    );

    it.each([
        'scripts/gen-daw-dsp-worklet.ts',
        'scripts/boundaries/dependency-cruiser.types.cjs',
        '.gitleaksignore',
        '.gitleaks.toml',
    ])('lets the product path decide browser selection when %s changes beside it', (toolingPath) => {
        const full = selectValidationPlan([toolingPath, 'src/app/bootstrap.ts'], INVENTORY);
        expect(full).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(full)).toEqual(fullInventory(INVENTORY));

        const paths = [toolingPath, TUNER];
        const productPaths = productPathsOf(paths, INVENTORY, false);
        expect(productPaths).toEqual([TUNER]);
        expect(canNarrow({ productPaths, candidateDiff: `M\0${TUNER}\0`, integrationDiff: '' })).toBe(true);
        const narrow = selectValidationPlan(paths, INVENTORY, new Map(), false, {
            kind: 'narrow',
            specs: [...TUNER_SPECS],
            browserAi: false,
            owners: ['Tuner'],
        });
        expect(narrow).toMatchObject({ profile: 'broad', browser: true, browserAi: false });
        expect(allSelected(narrow)).toEqual([...TUNER_SPECS].sort());
    });

    it('keeps Markdown inside product trees on the product route', () => {
        const plan = selectValidationPlan(['src/modules/Tuner/notes.md'], INVENTORY);
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
    });

    it.each([
        'src/app/AGENTS.md',
        'src/modules/Tuner/CLAUDE.md',
        'src/infra/ZCODE.md',
        'src/modules/GrandBoule/GEMINI.md',
        'src/app/CODEX.md',
        'src/app/KIMI.md',
        'tests/e2e/AGENTS.md',
    ])('keeps per-vendor agent guidance %s on broad non-browser validation', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject(BROAD_WITHOUT_BROWSER);
        expect(plan.reasons).toEqual([
            { path, reason: 'repository tooling; broad non-browser validation without browser execution' },
        ]);
        expect(productPathsOf([path], INVENTORY, false)).toEqual([]);
    });

    it('lets the product path decide browser selection when agent guidance changes beside it', () => {
        expect(productPathsOf(['src/modules/Tuner/AGENTS.md', TUNER], INVENTORY, false)).toEqual([TUNER]);
    });

    it.each([
        'public/AGENTS.md',
        'src/modules/Tuner/notes.md',
        'src/app/agents.md',
        'src/app/AGENTS.mdx',
        'src/app/AGENTS.md.bak',
        'src/app/NOTAGENTS.md',
        'src/modules/Tuner/README.md',
    ])('retains full browser coverage for non-guidance Markdown %s', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        expect(productPathsOf([path], INVENTORY, false)).toEqual([path]);
    });

    it('keeps full browser coverage when agent guidance is renamed to product code', () => {
        const plan = selectValidationPlan(
            parseChangedPaths('R100\0src/app/AGENTS.md\0src/app/bootstrap.ts\0'),
            INVENTORY
        );
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
    });

    it.each([
        '.dependency-cruiser-known-violations.json',
        '.dependency-cruiser-known-violations-worker-spawns.json',
        '.dependency-cruiser-known-violations-reachability.json',
        '.dependency-cruiser-known-violations-types.json',
        '.dependency-cruiser-known-violations-tests.json',
    ])('keeps deletion of %s on broad non-browser validation', (path) => {
        expect(selectValidationPlan(parseChangedPaths(`D\0${path}\0`), INVENTORY)).toMatchObject(BROAD_WITHOUT_BROWSER);
    });

    it.each([
        'crates/sourdaw-native/src/lib.rs',
        'crates/daw-dsp/src/filters.rs',
        'crates/daw-dsp/Cargo.toml',
        'Cargo.toml',
        'Cargo.lock',
        'rust-toolchain.toml',
        '.github/workflows/nightly.yml',
        'evidence/agent-campaign/manifest.json',
        'evidence/agent-campaign/corpora/held-out.json',
        '.dependency-cruiser.cjs',
        '.dependency-cruiser.shared.cjs',
        '.dependency-cruiser-known-violations-contract-reexports.json',
        '.dependency-cruiser.module-tiers.cjs',
        '.dependency-cruiser-known-violations.json',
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
    ])('keeps %s on broad non-browser validation', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject(BROAD_WITHOUT_BROWSER);
        expect(plan.reasons).toEqual([
            { path, reason: 'repository tooling; broad non-browser validation without browser execution' },
        ]);
        expect(productPathsOf([path], INVENTORY, false)).toEqual([]);
    });

    it.each([
        'crates/daw-dsp/src/filters.rs',
        'Cargo.lock',
        '.github/workflows/nightly.yml',
        'evidence/agent-campaign/manifest.json',
        '.dependency-cruiser.cjs',
        'eslint.config.mjs',
    ])('lets the feature presentation narrow when %s changes beside it', (path) => {
        expect(productPathsOf([path, TUNER], INVENTORY, false)).toEqual([TUNER]);
    });

    it.each([
        'public/wasm/daw-dsp/daw_dsp_bg.wasm',
        'src/modules/AudioEngine/wasm/daw_dsp.js',
        'crates/daw-dsp/src/grinder/nam/fixtures/lstm.nam',
        'crates/daw-dsp/src/foo.json',
        'src/foo.rs',
        '.github/workflows/health-gates.yml',
        '.github/workflows/heavy-gates.yml',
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
    ])('retains full browser coverage for %s', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        expect(productPathsOf([path], INVENTORY, false)).toEqual([path]);
    });

    it('keeps full browser coverage when a Rust source is renamed to product code', () => {
        const plan = selectValidationPlan(
            parseChangedPaths('R100\0crates/daw-dsp/src/a.rs\0src/app/bootstrap.ts\0'),
            INVENTORY
        );
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
    });
});

const UNIT_SPEC_REASON = 'unit test source; broad non-browser validation without browser execution';

function e2eSourceReferences(): { file: string; reference: string }[] {
    const references: { file: string; reference: string }[] = [];
    for (const entry of readdirSync('tests/e2e', { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) {
            continue;
        }
        const file = posix.join(entry.parentPath, entry.name);
        for (const [match] of readFileSync(file, 'utf8').matchAll(/(?<![\w-])(?:src|#)\/[\w./@-]*/g)) {
            references.push({ file, reference: match.replace(/^#\//, 'src/') });
        }
    }
    return references;
}

describe('unit test sources select no browser suite', () => {
    it.each([
        'src/modules/AudioEngine/repositories/devices/toneShaping/__tests__/createDeEsser.spec.ts',
        'src/modules/Tuner/presentations/views/__tests__/TunerPanel.integration.spec.tsx',
        'src/modules/Tuner/useCases/detectPitch.test.ts',
    ])('keeps a lone %s on broad non-browser validation', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql: true });
        expect(plan.reasons).toEqual([{ path, reason: UNIT_SPEC_REASON }]);
        expect(productPathsOf([path], INVENTORY, false)).toEqual([]);
    });

    it.each([
        'src/modules/BrowserAi/useCases/__tests__/ddspRenderProbe.ts',
        'src/modules/Tuner/presentations/views/__tests__/tunerFixture.ts',
        'src/modules/Tuner/presentations/views/TunerPanel.e2e.spec.ts',
        'src/modules/Tuner/presentations/views/__tests__/TunerPanel.SPEC.ts',
        'electron/main/__tests__/foo.spec.ts',
    ])('retains full browser coverage for %s', (path) => {
        const plan = selectValidationPlan([path], INVENTORY);
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        expect(productPathsOf([path], INVENTORY, false)).toEqual([path]);
    });

    it('lets a shared product path beside a unit spec select full coverage', () => {
        const plan = selectValidationPlan(
            ['src/modules/Tuner/useCases/__tests__/detectPitch.spec.ts', 'src/app/bootstrap.ts'],
            INVENTORY
        );
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
    });

    it.each(['R100\0src/a/__tests__/x.spec.ts\0src/a/x.ts\0', 'R100\0src/a/x.ts\0src/a/__tests__/x.spec.ts\0'])(
        'selects full coverage when a rename crosses between a unit spec and a source: %j',
        (diff) => {
            const plan = selectValidationPlan(parseChangedPaths(diff), INVENTORY);
            expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: true });
            expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        }
    );

    it('lets the presentation path decide browser selection when its unit spec changes beside it', () => {
        const unitSpec = 'src/modules/Tuner/presentations/views/__tests__/TunerPanel.spec.tsx';
        const paths = [unitSpec, TUNER];
        const productPaths = productPathsOf(paths, INVENTORY, false);
        expect(productPaths).toEqual([TUNER]);
        expect(canNarrow({ productPaths, candidateDiff: `M\0${unitSpec}\0M\0${TUNER}\0`, integrationDiff: '' })).toBe(
            true
        );
        const narrow = selectValidationPlan(paths, INVENTORY, new Map(), false, {
            kind: 'narrow',
            specs: [...TUNER_SPECS],
            browserAi: false,
            owners: ['Tuner'],
        });
        expect(narrow).toMatchObject({ profile: 'broad', browser: true, browserAi: false });
        expect(allSelected(narrow)).toEqual([...TUNER_SPECS].sort());
    });

    it('holds the premise that no browser harness file references a Vitest-collected source', () => {
        const references = e2eSourceReferences();
        expect(references.map(({ reference }) => reference)).toContain(
            'src/modules/BrowserAi/useCases/__tests__/ddspRenderProbe.ts'
        );
        const collected = references.filter(({ reference }) =>
            ['', '.ts', '.tsx', '.js', '.jsx'].some((extension) => isVitestCollected(`${reference}${extension}`))
        );
        expect(collected).toEqual([]);
    });
});

const HELPER = 'tests/e2e/chosenProjectDirectory.ts';
const SRC_FIXTURE = 'src/modules/AudioRendering/useCases/audioExport/__tests__/wavReportFixtures.ts';
const FULL_REASON = 'product, shared, deleted, renamed, or unclassified dependency; full browser coverage';

describe('test-side modules select the browser specs importing them', () => {
    const helperRoute: TestSideRoute = { path: HELPER, kind: 'specs', specs: [...TUNER_SPECS] };

    function planWith(paths: string[], routes: TestSideRoute[], affected?: Parameters<typeof selectValidationPlan>[4]) {
        return selectValidationPlan(paths, INVENTORY, new Map(), false, affected, undefined, routes);
    }

    it('selects exactly the specs a helper reaches', () => {
        const plan = planWith([HELPER], [helperRoute]);
        expect(allSelected(plan)).toEqual([...TUNER_SPECS].sort());
        expect(plan).toMatchObject({ profile: 'broad', browser: true, browserAi: false, codeql: true });
        expect(plan.reasons).toEqual([{ path: HELPER, reason: 'test-side module imported by 2 browser specs' }]);
    });

    it('routes a src fixture no browser spec reaches to broad validation without browser execution', () => {
        const plan = planWith([SRC_FIXTURE], [{ path: SRC_FIXTURE, kind: 'specs', specs: [] }]);
        expect(plan).toMatchObject({ ...BROAD_WITHOUT_BROWSER, codeql: true });
        expect(plan.reasons).toEqual([{ path: SRC_FIXTURE, reason: TEST_FIXTURE_REASON }]);
    });

    it('widens a full route and a route naming an uncollected spec', () => {
        const full = planWith([HELPER], [{ path: HELPER, kind: 'full', reason: 'imported by no browser spec' }]);
        expect(allSelected(full)).toEqual(fullInventory(INVENTORY));
        expect(full).toMatchObject({ browser: true, browserAi: true });
        expect(full.reasons).toEqual([
            { path: HELPER, reason: `${FULL_REASON}; test-side module imported by no browser spec` },
        ]);
        const stale = planWith([HELPER], [{ path: HELPER, kind: 'specs', specs: ['tests/e2e/retired.spec.ts'] }]);
        expect(allSelected(stale)).toEqual(fullInventory(INVENTORY));
    });

    it('keeps the route of a path without a test-side route', () => {
        const plan = planWith([SRC_FIXTURE], [helperRoute]);
        expect(allSelected(plan)).toEqual(fullInventory(INVENTORY));
        expect(plan.reasons).toEqual([{ path: SRC_FIXTURE, reason: FULL_REASON }]);
    });

    it('keeps a product path on its own route and unions in the helper specs', () => {
        const undoRoute: TestSideRoute = { path: HELPER, kind: 'specs', specs: ['tests/e2e/undo.spec.ts'] };
        const narrowed = planWith([HELPER, TUNER], [undoRoute], {
            kind: 'narrow',
            specs: [TUNER_SPECS[0]],
            browserAi: false,
            owners: ['Tuner'],
        });
        expect(allSelected(narrowed)).toEqual([TUNER_SPECS[0], 'tests/e2e/undo.spec.ts'].sort());
        expect(narrowed.reasons).toEqual([
            { path: HELPER, reason: 'test-side module imported by 1 browser specs' },
            { path: TUNER, reason: 'affected feature owners: Tuner' },
        ]);
        const shared = planWith([HELPER, 'src/app/bootstrap.ts'], [undoRoute]);
        expect(allSelected(shared)).toEqual(fullInventory(INVENTORY));
        expect(shared.reasons).toContainEqual({ path: 'src/app/bootstrap.ts', reason: FULL_REASON });
    });

    it(
        'plans helper, fixture, deleted, and non-script test changes from the import graph',
        () => {
            const root = temporaryRoot();
            const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            const specs = [
                SMOKE_SPEC,
                'tests/e2e/exportDialog.spec.ts',
                'tests/e2e/importDialog.spec.ts',
                'tests/e2e/mixer.spec.ts',
            ];
            const loaded = 'src/app/__tests__/loadedFixture.ts';
            const sources: Record<string, string> = {
                'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '#/*': ['./src/*'] } } }),
                [HELPER]: 'export const chosen = 1;\n',
                [SRC_FIXTURE]: 'export const fixture = 1;\n',
                [loaded]: 'export const loaded = 1;\n',
                'src/app/bootstrap.ts':
                    "import { loaded } from './__tests__/loadedFixture';\nexport const boot = loaded;\n",
                'tests/e2e/fixtures/project.json': '{"tracks":[]}\n',
                [specs[1]!]:
                    "import { test } from '@playwright/test';\nimport { chosen } from './chosenProjectDirectory';\ntest('export', () => void chosen);\n",
                [specs[2]!]:
                    "import { test } from '@playwright/test';\nimport { chosen } from './chosenProjectDirectory';\ntest('import', () => void chosen);\n",
            };
            for (const [path, content] of Object.entries(sources)) {
                mkdirSync(join(root, path.slice(0, path.lastIndexOf('/') + 1) || '.'), { recursive: true });
                writeFileSync(join(root, path), content);
            }
            fixturePlaywright(root);
            fixtureBrowserCase(root, SMOKE_SPEC);
            fixtureBrowserCase(root, specs[3]!);
            git(['init', '--quiet']);
            git(['config', 'user.email', 'ci@example.invalid']);
            git(['config', 'user.name', 'Scope test']);
            git(['add', '.']);
            git(['commit', '--quiet', '-m', 'base']);
            const output = join(root, 'github-output');
            const planAfter = (change: () => void) => {
                const base = git(['rev-parse', 'HEAD']);
                change();
                git(['add', '--all', 'src', 'tests']);
                git(['commit', '--quiet', '-m', 'change']);
                const result = spawnSync(process.execPath, [resolve('scripts/prValidationScope.ts'), 'plan'], {
                    cwd: root,
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        BASE_SHA: base,
                        HEAD_SHA: git(['rev-parse', 'HEAD']),
                        GITHUB_OUTPUT: output,
                        E2E_COVERAGE_MAP: join(root, 'absent-coverage-map.json'),
                    },
                });
                expect(result.status, result.stderr).toBe(0);
                return JSON.parse(readFileSync(join(root, 'pr-validation-scope.json'), 'utf8')) as ReturnType<
                    typeof selectValidationPlan
                >;
            };
            const helper = planAfter(() => writeFileSync(join(root, HELPER), 'export const chosen = 2;\n'));
            expect(allSelected(helper)).toEqual([specs[1], specs[2]].sort());
            expect(helper.reasons).toEqual([{ path: HELPER, reason: 'test-side module imported by 2 browser specs' }]);

            const fixture = planAfter(() => writeFileSync(join(root, SRC_FIXTURE), 'export const fixture = 2;\n'));
            expect(fixture).toMatchObject(BROAD_WITHOUT_BROWSER);
            expect(fixture.reasons).toEqual([{ path: SRC_FIXTURE, reason: TEST_FIXTURE_REASON }]);

            const productLoaded = planAfter(() => writeFileSync(join(root, loaded), 'export const loaded = 2;\n'));
            expect(allSelected(productLoaded)).toEqual(fullInventory(specs));
            expect(productLoaded.reasons[0]).toMatchObject({ path: loaded });
            expect(productLoaded.reasons[0]!.reason).not.toContain('test-side');

            const json = planAfter(() => writeFileSync(join(root, 'tests/e2e/fixtures/project.json'), '{}\n'));
            expect(allSelected(json)).toEqual(fullInventory(specs));

            const deleted = planAfter(() => {
                writeFileSync(
                    join(root, specs[1]!),
                    "import { test } from '@playwright/test';\ntest('export', () => {});\n"
                );
                writeFileSync(
                    join(root, specs[2]!),
                    "import { test } from '@playwright/test';\ntest('import', () => {});\n"
                );
                rmSync(join(root, HELPER));
            });
            expect(allSelected(deleted)).toEqual(fullInventory(specs));
            const deletedReason = deleted.reasons.find((row) => row.path === HELPER)?.reason;
            expect(deletedReason).toContain(FULL_REASON);
            expect(deletedReason).not.toContain('test-side');
        },
        GIT_PLANNER_CASE_TIMEOUT_MS
    );
});
