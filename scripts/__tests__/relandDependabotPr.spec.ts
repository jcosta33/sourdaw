import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    loadRepositorySnapshot,
    projectLicenseDistributionReleaseInventoryContract,
    readReleaseInventory,
    REQUIRED_SNAPSHOT_PATHS,
    validateReleaseInventory,
    type ReleaseInventory,
} from '../checkReleaseInventory.ts';
import { licenceInputDigest } from '../dependencyLicenseInputProjection.ts';
import {
    DEPENDENCY_LICENSE_PROOFS_PATH,
    DEPENDENCY_LICENSE_REPORT_PATH,
    SERVER_THIRD_PARTY_NOTICES_PATH,
} from '../dependencyLicenseReport.ts';
import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    GITHUB_HTTPS_REMOTE,
    githubAuthorizationGitEnv,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
} from '../githubAppIdentity.ts';
import { MAX_LANE_BRANCH_LENGTH, parseLaneBranch } from '../prContract.ts';
import {
    deriveDependabotCommitSubject,
    deriveDependabotLaneSlug,
    isAllowedDependencyFile,
    parseRelandDependabotArgs,
    relandDependabotPr,
    runCli,
    shellPort,
    type DependabotPullRequest,
    type RelandDependabotPort,
} from '../relandDependabotPr.ts';
import { LICENCE_PROJECTED_SNAPSHOT_PATHS } from '../releaseInventoryLicenceSnapshots.ts';
import { RELEASE_INVENTORY_PATH, restampDependencyBump } from '../restampDependencyBump.ts';

const REPOSITORY_ROOT = join(import.meta.dirname, '../..');
const GRAND_BOULE_DIGEST_PATH = 'crates/daw-dsp/src/grand_boule';
const SPDX_TEXT_PATHS = ['release/spdx-license-texts/MIT.txt', 'release/spdx-license-texts/Apache-2.0.txt'] as const;

const scratchRoots: string[] = [];

afterEach(() => {
    for (const root of scratchRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function writeFixtureFile(root: string, path: string, contents: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
}

function sha256Of(root: string, path: string): string {
    return createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex');
}

function createReleaseInventoryFixture(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-reland-inv-')));
    scratchRoots.push(root);
    const projected: Readonly<Record<string, string>> = {
        'package.json': '{\n    "license": "Apache-2.0",\n    "scripts": { "build": "vite build" }\n}\n',
        'Cargo.toml': '[workspace]\nmembers = ["crates/demo"]\nresolver = "2"\n',
    };
    for (const path of REQUIRED_SNAPSHOT_PATHS) {
        writeFixtureFile(root, path, projected[path] ?? `${path} fixture\n`);
    }
    writeFixtureFile(root, 'LICENSE', 'fixture license\n');
    writeFixtureFile(root, 'NOTICE', 'fixture notice\n');
    writeFixtureFile(root, DEPENDENCY_LICENSE_REPORT_PATH, 'fixture dependency licenses\n');
    writeFixtureFile(root, SERVER_THIRD_PARTY_NOTICES_PATH, 'fixture server notices\n');
    writeFixtureFile(root, GRAND_BOULE_DIGEST_PATH, 'fixture grand boule source\n');
    for (const path of SPDX_TEXT_PATHS) {
        writeFixtureFile(root, path, readFileSync(join(REPOSITORY_ROOT, path), 'utf8'));
    }
    writeFixtureFile(
        root,
        DEPENDENCY_LICENSE_PROOFS_PATH,
        `${JSON.stringify(
            {
                schemaVersion: 5,
                cargoRuntimeInventory: {
                    cargoLockSha256: sha256Of(root, 'Cargo.lock'),
                    sourceInputs: [],
                    featureSelection: { allFeatures: false, noDefaultFeatures: false, features: [] },
                    packages: [],
                },
                packages: {},
            },
            null,
            4
        )}\n`
    );
    const contract = projectLicenseDistributionReleaseInventoryContract(root);
    const surface = (id: string, digests: string[]): ReleaseInventory['surfaces'][number] => ({
        id,
        kind: 'source',
        retention: 'keep',
        owner: 'OS-01',
        releaseModes: ['source'],
        paths: ['**'],
        sources: ['git:example/repository'],
        revisions: ['deadbeef'],
        digests,
        licenses: ['Apache-2.0'],
        productSurfaces: ['source distribution'],
        evidence: ['package.json'],
        obligations: ['Preserve attribution.'],
    });
    const inventory: ReleaseInventory = {
        schemaVersion: 1,
        surfaces: [
            surface('javascript-dependencies', [
                `sha256:${sha256Of(root, 'pnpm-lock.yaml')}`,
                `sha256:${sha256Of(root, 'server/package-lock.json')}`,
                `sha256:${sha256Of(root, SERVER_THIRD_PARTY_NOTICES_PATH)}:${SERVER_THIRD_PARTY_NOTICES_PATH}`,
            ]),
            surface('collaboration-server', [`sha256:${sha256Of(root, 'server/package-lock.json')}`]),
            surface('rust-dependencies', [`sha256:${sha256Of(root, 'Cargo.lock')}`]),
            { ...surface('project-license-distribution', []), ...contract },
            surface('grand-boule', [
                `tracked-set-sha256:${sha256Of(root, GRAND_BOULE_DIGEST_PATH)}:${GRAND_BOULE_DIGEST_PATH}`,
            ]),
        ],
        snapshots: REQUIRED_SNAPSHOT_PATHS.map((path) => {
            if (LICENCE_PROJECTED_SNAPSHOT_PATHS.includes(path)) {
                return { path, ...licenceInputDigest(path, readFileSync(join(root, path))) };
            }
            return { path, sha256: sha256Of(root, path) };
        }),
        externalReferences: [],
        marks: [],
    };
    writeFixtureFile(root, RELEASE_INVENTORY_PATH, `${JSON.stringify(inventory, null, 4)}\n`);
    return root;
}

function sampleDependabotPr(overrides: Partial<DependabotPullRequest> = {}): DependabotPullRequest {
    return {
        number: 5432,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        state: 'open',
        mergedAt: null,
        baseRepo: REQUIRED_REPOSITORY,
        baseRef: REQUIRED_BASE_BRANCH,
        headRef: 'dependabot/npm_and_yarn/lodash-4.17.21',
        headSha: 'a'.repeat(40),
        authorLogin: 'dependabot[bot]',
        authorType: 'Bot',
        ...overrides,
    };
}

function fakePort(overrides: Partial<RelandDependabotPort> = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const laneRoot = '/repo/.agents/worktrees/build--dependabot-5432-npm-and-yarn-lodash-4-17-21';
    const port: RelandDependabotPort = {
        inspectPullRequest: () => sampleDependabotPr(),
        openLanePort: {
            primaryRoot: () => '/repo',
            pathExists: () => false,
            assertUnusedStackNamespace: () => undefined,
            ensureWorktreeParent: (path) => calls.push(`mkdir:${path}`),
            fetchMain: () => calls.push('fetchMain'),
            worktreeAdd: (path, branch) => calls.push(`worktreeAdd:${path}:${branch}`),
            stampAuthorIdentity: (path) => calls.push(`stamp:${path}`),
            saveAuthorModel: (branch, model) => calls.push(`model:${branch}:${model}`),
            nodeModulesLinkTarget: () => undefined,
            lock: (path) => calls.push(`lock:${path}`),
            guidanceWarning: () => undefined,
            log: (message) => logs.push(message),
        },
        fetchPullRequestHead: (lanePath, prNumber, headSha) => {
            calls.push(`fetchPr:${lanePath}:${prNumber}:${headSha}`);
        },
        resolveMergeBase: (lanePath, headSha) => {
            calls.push(`mergeBase:${lanePath}:${headSha}`);
            return 'b'.repeat(40);
        },
        hasDiff: (lanePath, mergeBase, headSha) => {
            calls.push(`hasDiff:${lanePath}:${mergeBase}:${headSha}`);
            return true;
        },
        listNonMergeCommits: (lanePath, mergeBase, headSha) => {
            calls.push(`revList:${lanePath}:${mergeBase}:${headSha}`);
            return ['c'.repeat(40)];
        },
        cherryPickNoCommit: (lanePath, commits) => {
            calls.push(`cherryPick:${lanePath}:${commits.join(',')}`);
        },
        resetMerge: (lanePath) => {
            calls.push(`resetMerge:${lanePath}`);
        },
        listStagedFiles: (lanePath) => {
            calls.push(`staged:${lanePath}`);
            return ['package.json', 'pnpm-lock.yaml'];
        },
        hasRootNodeModules: () => true,
        prepareRootNpm: (lanePath) => {
            calls.push(`prepRootNpm:${lanePath}`);
        },
        prepareServerNpm: (lanePath) => {
            calls.push(`prepServerNpm:${lanePath}`);
        },
        prepareCargo: (lanePath) => {
            calls.push(`prepCargo:${lanePath}`);
        },
        restampDependencyBump: (lanePath) => {
            calls.push(`restamp:${lanePath}`);
            return { ok: true, output: 'restamped: release/open-source-inventory.json\n' };
        },
        checkReleaseInventory: (lanePath) => {
            calls.push(`inventory:${lanePath}`);
        },
        listChangedFiles: (lanePath) => {
            calls.push(`status:${lanePath}`);
            return ['package.json', 'pnpm-lock.yaml', 'release/open-source-inventory.json'];
        },
        commitChanges: (lanePath, paths, subject) => {
            calls.push(`commit:${lanePath}:${paths.join(',')}:${subject}`);
            return 'd'.repeat(40);
        },
        log: (message) => logs.push(message),
        ...overrides,
    };
    return { port, calls, logs, laneRoot };
}

describe('defect reproduction: un-restamped lockfile bump breaks release inventory until restampDependencyBump runs', () => {
    it('rejects a bumped pnpm-lock.yaml snapshot until restampDependencyBump reconciles the inventory', () => {
        const root = createReleaseInventoryFixture();
        writeFixtureFile(root, 'pnpm-lock.yaml', 'dependabot bumped pnpm lockfile\n');
        const bumpedDigest = sha256Of(root, 'pnpm-lock.yaml');

        const beforeInventory = readReleaseInventory(root);
        const beforeSnapshot = loadRepositorySnapshot(root, beforeInventory, [
            ...REQUIRED_SNAPSHOT_PATHS,
            'LICENSE',
            'NOTICE',
            DEPENDENCY_LICENSE_REPORT_PATH,
            SERVER_THIRD_PARTY_NOTICES_PATH,
            GRAND_BOULE_DIGEST_PATH,
            DEPENDENCY_LICENSE_PROOFS_PATH,
            RELEASE_INVENTORY_PATH,
            ...SPDX_TEXT_PATHS,
        ]);
        const beforeErrors = validateReleaseInventory(beforeInventory, beforeSnapshot).filter((error) =>
            /drifted|digest must match/u.test(error)
        );
        expect(beforeErrors).toEqual(
            expect.arrayContaining([
                'pnpm-lock.yaml: snapshot drifted',
                `javascript-dependencies: digest must match pnpm-lock.yaml snapshot (sha256:${bumpedDigest})`,
            ])
        );

        const restampResult = restampDependencyBump(root, {
            resolveInstalled: () => ({ records: [], cargoSourceDirectories: {} }),
            writeArtifacts: () => undefined,
            verify: () => [],
        });
        expect(restampResult.ok).toBe(true);

        const afterInventory = readReleaseInventory(root);
        const afterSnapshot = loadRepositorySnapshot(root, afterInventory, [
            ...REQUIRED_SNAPSHOT_PATHS,
            'LICENSE',
            'NOTICE',
            DEPENDENCY_LICENSE_REPORT_PATH,
            SERVER_THIRD_PARTY_NOTICES_PATH,
            GRAND_BOULE_DIGEST_PATH,
            DEPENDENCY_LICENSE_PROOFS_PATH,
            RELEASE_INVENTORY_PATH,
            ...SPDX_TEXT_PATHS,
        ]);
        const afterErrors = validateReleaseInventory(afterInventory, afterSnapshot).filter((error) =>
            /drifted|digest must match/u.test(error)
        );
        expect(afterErrors).toEqual([]);
    });
});

describe('parseRelandDependabotArgs', () => {
    it('parses required pr-number and --model with defaults', () => {
        expect(parseRelandDependabotArgs(['5432', '--model', 'glm-5.3'])).toEqual({
            help: false,
            prNumber: 5432,
            model: 'glm-5.3',
            type: 'build',
        });
        expect(parseRelandDependabotArgs(['--model', 'GLM-5.3-Flash', '5432'])).toEqual({
            help: false,
            prNumber: 5432,
            model: 'glm-5.3-flash',
            type: 'build',
        });
    });

    it('parses optional --type, --slug, and --path', () => {
        expect(
            parseRelandDependabotArgs([
                '5432',
                '--model',
                'gpt-5.2-codex',
                '--type',
                'fix',
                '--slug',
                'lodash-bump',
                '--path',
                '/tmp/custom-lane',
            ])
        ).toEqual({
            help: false,
            prNumber: 5432,
            model: 'gpt-5.2-codex',
            type: 'fix',
            slug: 'lodash-bump',
            path: '/tmp/custom-lane',
        });
    });

    it('supports --help alone and rejects --help with extra arguments', () => {
        expect(parseRelandDependabotArgs(['--help'])).toEqual({ help: true });
        expect(() => parseRelandDependabotArgs(['5432', '--help'])).toThrow(/--help takes no other arguments/);
        expect(() => parseRelandDependabotArgs(['--help', '5432'])).toThrow(/--help takes no other arguments/);
    });

    it.each([
        [[], /usage: pnpm lane:reland-dependabot/],
        [['0', '--model', 'glm-5.3'], /positive safe integer/],
        [['05432', '--model', 'glm-5.3'], /positive safe integer/],
        [['-5', '--model', 'glm-5.3'], /unknown option|positive safe integer/],
        [['abc', '--model', 'glm-5.3'], /positive safe integer/],
        [['9007199254740992', '--model', 'glm-5.3'], /positive safe integer/],
        [['5432', '5433', '--model', 'glm-5.3'], /unexpected argument/],
        [['5432'], /--model is required/],
        [['5432', '--model'], /--model requires/],
        [['5432', '--model', '--type', 'fix'], /--model requires/],
        [['5432', '--model', 'bad_model'], /--model must be/],
        [['5432', '--model', 'glm-5.3', '--model', 'glm-5.3'], /duplicate --model/],
        [['5432', '--model', 'glm-5.3', '--type', 'feat'], /--type must be build or fix/],
        [['5432', '--model', 'glm-5.3', '--type', 'style'], /--type must be build or fix/],
        [['5432', '--model', 'glm-5.3', '--type'], /--type requires/],
        [['5432', '--model', 'glm-5.3', '--type', 'build', '--type', 'fix'], /duplicate --type/],
        [['5432', '--model', 'glm-5.3', '--slug', 'Bad_Slug'], /lane slug must match/],
        [['5432', '--model', 'glm-5.3', '--slug', '1234'], /must not be purely numeric/],
        [['5432', '--model', 'glm-5.3', '--slug', 'a'.repeat(100)], /not a valid lane branch/],
        [['5432', '--model', 'glm-5.3', '--slug'], /--slug requires/],
        [['5432', '--model', 'glm-5.3', '--path', 'relative/lane'], /--path requires an absolute/],
        [['5432', '--model', 'glm-5.3', '--path'], /--path requires an absolute/],
        [['5432', '--model', 'glm-5.3', '--unknown'], /unknown option: --unknown/],
    ])('rejects invalid args %j', (argv, expected) => {
        expect(() => parseRelandDependabotArgs(argv)).toThrow(expected);
    });
});

describe('deriveDependabotLaneSlug', () => {
    it('derives a deterministic lowercase slug passing parseLaneBranch within MAX_LANE_BRANCH_LENGTH', () => {
        const slug = deriveDependabotLaneSlug(5432, 'dependabot/npm_and_yarn/lodash-4.17.21', 'build');
        expect(slug).toBe('dependabot-5432-npm-and-yarn-lodash-4-17-21');
        expect(parseLaneBranch(`build/${slug}`)).toEqual({ prefix: 'build', slug });
    });

    it('truncates oversized headRefName cleanly without trailing dashes or exceeding MAX_LANE_BRANCH_LENGTH', () => {
        const longHead = `dependabot/npm_and_yarn/${'very-long-package-name-'.repeat(8)}1.2.3`;
        const slug = deriveDependabotLaneSlug(5432, longHead, 'build');
        const branch = `build/${slug}`;
        expect(branch.length).toBeLessThanOrEqual(MAX_LANE_BRANCH_LENGTH);
        expect(slug.endsWith('-')).toBe(false);
        expect(parseLaneBranch(branch)).toEqual({ prefix: 'build', slug });
    });

    it('falls back cleanly when headRefName has no alphanumeric tail after dependabot/', () => {
        const slug = deriveDependabotLaneSlug(5432, 'dependabot///___', 'fix');
        expect(slug).toBe('dependabot-5432-update');
        expect(parseLaneBranch(`fix/${slug}`)).toEqual({ prefix: 'fix', slug });
    });
});

describe('deriveDependabotCommitSubject', () => {
    it('builds a conventional deps subject from Dependabot title and keeps already conventional titles', () => {
        expect(deriveDependabotCommitSubject('Bump lodash from 4.17.20 to 4.17.21', 'build')).toBe(
            'build(deps): bump lodash from 4.17.20 to 4.17.21'
        );
        expect(deriveDependabotCommitSubject('Bump serde from 1.0.200 to 1.0.210', 'fix')).toBe(
            'fix(deps): bump serde from 1.0.200 to 1.0.210'
        );
        expect(deriveDependabotCommitSubject('build(deps): bump tokio from 1.38.0 to 1.38.1', 'build')).toBe(
            'build(deps): bump tokio from 1.38.0 to 1.38.1'
        );
    });

    it('strips control characters and line separators and caps subject length at 100 chars', () => {
        expect(deriveDependabotCommitSubject('Bump\tfoo\n\rfrom 1.0\u2028to\u20292.0', 'build')).toBe(
            'build(deps): bump foo from 1.0 to 2.0'
        );
        const long = deriveDependabotCommitSubject(`Bump ${'package-name-'.repeat(12)}from 1.0.0 to 2.0.0`, 'build');
        expect(long.length).toBeLessThanOrEqual(100);
        expect(long.startsWith('build(deps): ')).toBe(true);
    });

    it('rejects closing keywords even past char 100 and rejects empty titles', () => {
        expect(() => deriveDependabotCommitSubject('Bump lodash (Fixes #123)', 'build')).toThrow(
            /issue-closing reference/
        );
        expect(() => deriveDependabotCommitSubject(`Bump ${'very-long-name-'.repeat(8)}Closes #42`, 'build')).toThrow(
            /issue-closing reference/
        );
        expect(() => deriveDependabotCommitSubject('\n\t\r', 'build')).toThrow(/empty/);
    });
});

describe('relandDependabotPr precondition and failure handling', () => {
    it.each([
        ['wrong PR number', { number: 9999 }, /PR #5432.*9999/],
        ['closed PR', { state: 'closed' }, /state must be OPEN/],
        ['merged PR', { mergedAt: '2026-12-01T00:00:00Z' }, /already merged/],
        ['foreign base repository', { baseRepo: 'evil/sourdaw' }, /base repository/],
        ['non-main base branch', { baseRef: 'develop' }, /base branch/],
        ['non-dependabot head branch', { headRef: 'fix/5432/something' }, /dependabot\//],
        ['non-dependabot author login', { authorLogin: 'octocat' }, /dependabot\[bot\]/],
        ['non-bot author type', { authorType: 'User' }, /Bot/],
        ['invalid head SHA', { headSha: 'not-a-sha' }, /40-character lowercase hexadecimal/],
    ])('refuses %s before opening a lane', (_label, overrides, expectedError) => {
        const { port, calls } = fakePort({
            inspectPullRequest: () => sampleDependabotPr(overrides),
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            expectedError
        );
        expect(calls).toEqual([]);
    });

    it('refuses an empty diff cleanly before cherry-pick', () => {
        const { port, calls } = fakePort({
            hasDiff: () => false,
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            /introduces no changes/
        );
        expect(calls.some((call) => call.startsWith('cherryPick:'))).toBe(false);
    });

    it('resets merge and names lanePath, prNumber, headSha, and manual steps on cherry-pick conflict', () => {
        const { port, calls, laneRoot } = fakePort({
            cherryPickNoCommit: () => {
                throw new Error('conflict in pnpm-lock.yaml');
            },
        });

        let caught: unknown;
        try {
            relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toContain(laneRoot);
        expect(message).toContain('#5432');
        expect(message).toContain('a'.repeat(40));
        expect(message).toContain('To resolve manually:');
        expect(calls).toContain(`resetMerge:${laneRoot}`);
        expect(calls.some((call) => call.startsWith('restamp:') || call.startsWith('commit:'))).toBe(false);
    });

    it('fails closed when Dependabot PR modifies files outside dependency manifests and lockfiles', () => {
        const { port, calls } = fakePort({
            listStagedFiles: () => ['pnpm-lock.yaml', '.github/workflows/ci.yml', 'src/index.ts'],
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            /unexpected non-dependency files.*\.github\/workflows\/ci\.yml, src\/index\.ts/
        );
        expect(
            calls.some((call) => call.startsWith('prep') || call.startsWith('restamp:') || call.startsWith('commit:'))
        ).toBe(false);
    });

    it('rejects nested package.json manifests outside root and server', () => {
        expect(isAllowedDependencyFile('package.json')).toBe(true);
        expect(isAllowedDependencyFile('server/package.json')).toBe(true);
        expect(isAllowedDependencyFile('.github/actions/setup-pnpm/bootstrap/package.json')).toBe(false);
        expect(isAllowedDependencyFile('public/wasm/daw-dsp/package.json')).toBe(false);

        const { port, calls } = fakePort({
            listStagedFiles: () => [
                'pnpm-lock.yaml',
                '.github/actions/setup-pnpm/bootstrap/package.json',
                'public/wasm/daw-dsp/package.json',
            ],
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            /unexpected non-dependency files.*\.github\/actions\/setup-pnpm\/bootstrap\/package\.json, public\/wasm\/daw-dsp\/package\.json/
        );
        expect(
            calls.some((call) => call.startsWith('prep') || call.startsWith('restamp:') || call.startsWith('commit:'))
        ).toBe(false);
    });

    it('runs only the ecosystem prep commands matching changed files', () => {
        const rootOnly = fakePort({
            listStagedFiles: () => ['package.json', 'pnpm-lock.yaml'],
        });
        relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, rootOnly.port);
        expect(rootOnly.calls).toContain(`prepRootNpm:${rootOnly.laneRoot}`);
        expect(rootOnly.calls).not.toContain(`prepServerNpm:${rootOnly.laneRoot}`);
        expect(rootOnly.calls).not.toContain(`prepCargo:${rootOnly.laneRoot}`);

        const serverAndCargo = fakePort({
            listStagedFiles: () => ['server/package-lock.json', 'crates/daw-dsp/Cargo.toml', 'Cargo.lock'],
        });
        relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, serverAndCargo.port);
        expect(serverAndCargo.calls).not.toContain(`prepRootNpm:${serverAndCargo.laneRoot}`);
        expect(serverAndCargo.calls).toContain(`prepServerNpm:${serverAndCargo.laneRoot}`);
        expect(serverAndCargo.calls).toContain(`prepCargo:${serverAndCargo.laneRoot}`);
    });

    it('prepares root node_modules even on a Cargo-only bump when lane node_modules is missing', () => {
        const cargoOnly = fakePort({
            listStagedFiles: () => ['crates/daw-dsp/Cargo.toml', 'Cargo.lock'],
            hasRootNodeModules: () => false,
        });
        relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, cargoOnly.port);
        expect(cargoOnly.calls).toContain(`prepRootNpm:${cargoOnly.laneRoot}`);
        expect(cargoOnly.calls).not.toContain(`prepServerNpm:${cargoOnly.laneRoot}`);
        expect(cargoOnly.calls).toContain(`prepCargo:${cargoOnly.laneRoot}`);
    });

    it('refuses to commit when restampDependencyBump fails and surfaces lanePath and output', () => {
        const { port, calls, laneRoot } = fakePort({
            restampDependencyBump: () => ({ ok: false, output: 'unproven npm license for evil-pkg@1.0.0\n' }),
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            new RegExp(`restampDependencyBump failed in ${laneRoot}[\\s\\S]*evil-pkg@1\\.0\\.0`)
        );
        expect(calls.some((call) => call.startsWith('commit:'))).toBe(false);
    });

    it('refuses to commit when checkReleaseInventory fails and surfaces lanePath', () => {
        const { port, calls, laneRoot } = fakePort({
            checkReleaseInventory: () => {
                throw new Error('release inventory surface mismatch');
            },
        });

        expect(() => relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, port)).toThrow(
            new RegExp(`checkReleaseInventory failed in ${laneRoot}[\\s\\S]*release inventory surface mismatch`)
        );
        expect(calls.some((call) => call.startsWith('commit:'))).toBe(false);
    });
});

describe('runCli', () => {
    it('prints usage and exits 0 on --help without constructing a port', () => {
        const logs: string[] = [];
        const logSpy = vi
            .spyOn(console, 'log')
            .mockImplementation((...values: unknown[]) => logs.push(values.join(' ')));
        const createPort = vi.fn(() => fakePort().port);
        try {
            expect(runCli(['--help'], createPort)).toBe(0);
        } finally {
            logSpy.mockRestore();
        }
        expect(createPort).not.toHaveBeenCalled();
        expect(logs[0]).toContain('Usage: pnpm lane:reland-dependabot');
    });

    it('prints errors to stderr and exits 1 on invalid CLI args', () => {
        const errors: string[] = [];
        const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
        try {
            expect(runCli(['5432'], () => fakePort().port)).toBe(1);
        } finally {
            errorSpy.mockRestore();
        }
        expect(errors[0]).toContain('--model is required');
    });
});

describe('shellPort contracts and repository hygiene', () => {
    it('wires package.json lane:reland-dependabot and keeps scripts/relandDependabotPr.ts free of literal URLs', () => {
        const pkgRaw: unknown = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8'));
        if (typeof pkgRaw !== 'object' || pkgRaw === null || !('scripts' in pkgRaw)) {
            throw new Error('package.json is missing scripts');
        }
        const scripts = pkgRaw.scripts;
        if (typeof scripts !== 'object' || scripts === null) {
            throw new Error('package.json scripts must be an object');
        }
        expect(Reflect.get(scripts, 'lane:reland-dependabot')).toBe('node scripts/relandDependabotPr.ts');

        const source = readFileSync(join(REPOSITORY_ROOT, 'scripts/relandDependabotPr.ts'), 'utf8');
        expect(source).not.toMatch(/https?:\/\//i);
    });

    it('queries read-only gh api for the required repository and rejects malformed JSON', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-reland-gh-')));
        scratchRoots.push(root);
        execFileSync('git', ['init', '-b', 'main'], { cwd: root });

        const captureCalls: Array<{ command: string; args: string[] }> = [];
        const port = shellPort(
            (command, args) => {
                if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
                    return join(root, '.git');
                }
                captureCalls.push({ command, args });
                return JSON.stringify({
                    number: 5432,
                    title: 'Bump lodash from 4.17.20 to 4.17.21',
                    state: 'open',
                    merged_at: null,
                    base: { ref: REQUIRED_BASE_BRANCH, repo: { full_name: REQUIRED_REPOSITORY } },
                    head: { ref: 'dependabot/npm_and_yarn/lodash-4.17.21', sha: 'a'.repeat(40) },
                    user: { login: 'dependabot[bot]', type: 'Bot' },
                });
            },
            () => undefined,
            root
        );

        expect(port.inspectPullRequest(5432)).toEqual(sampleDependabotPr());
        expect(captureCalls).toEqual([{ command: 'gh', args: ['api', `repos/${REQUIRED_REPOSITORY}/pulls/5432`] }]);

        const malformedPort = shellPort(
            (command, args) => {
                if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
                    return join(root, '.git');
                }
                return '{"number": 5432}';
            },
            () => undefined,
            root
        );
        expect(() => malformedPort.inspectPullRequest(5432)).toThrow(/incomplete payload/);
    });

    it('commits staged and restamped files via gitCheckpoint.ts add and commit in lanePath', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-reland-ckpt-')));
        scratchRoots.push(root);
        execFileSync('git', ['init', '-b', 'main'], { cwd: root });

        const runCalls: Array<{ command: string; args: string[]; cwd?: string }> = [];
        const port = shellPort(
            (command, args) => {
                if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
                    return join(root, '.git');
                }
                if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--verify') {
                    return 'e'.repeat(40);
                }
                return '';
            },
            (command, args, options) => {
                runCalls.push({ command, args, cwd: options?.cwd });
            },
            root
        );

        const sha = port.commitChanges(
            '/lane/path',
            ['pnpm-lock.yaml', 'release/open-source-inventory.json'],
            'build(deps): bump lodash'
        );
        expect(sha).toBe('e'.repeat(40));
        expect(runCalls).toEqual([
            {
                command: 'node',
                args: ['scripts/gitCheckpoint.ts', 'add', '--', 'pnpm-lock.yaml', 'release/open-source-inventory.json'],
                cwd: '/lane/path',
            },
            {
                command: 'node',
                args: ['scripts/gitCheckpoint.ts', 'commit', '-m', 'build(deps): bump lodash'],
                cwd: '/lane/path',
            },
        ]);
    });

    it('runs restampDependencyBump and checkReleaseInventory in lanePath as child processes', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-reland-child-')));
        scratchRoots.push(root);
        execFileSync('git', ['init', '-b', 'main'], { cwd: root });

        const runCalls: Array<{ command: string; args: string[]; cwd?: string }> = [];
        let failRestamp = false;
        const port = shellPort(
            (command, args) => {
                if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--git-common-dir') {
                    return join(root, '.git');
                }
                return '';
            },
            (command, args, options) => {
                runCalls.push({ command, args, cwd: options?.cwd });
                if (failRestamp) {
                    throw new Error('unproven npm license');
                }
            },
            root
        );

        expect(port.restampDependencyBump('/lane/path')).toEqual({ ok: true, output: '' });
        port.checkReleaseInventory('/lane/path');
        expect(runCalls).toEqual([
            { command: 'node', args: ['scripts/restampDependencyBump.ts'], cwd: '/lane/path' },
            { command: 'node', args: ['scripts/checkReleaseInventory.ts'], cwd: '/lane/path' },
        ]);

        failRestamp = true;
        expect(port.restampDependencyBump('/lane/path')).toEqual({ ok: false, output: 'unproven npm license' });
    });
});

describe('real local git repository integration', () => {
    it('fetches refs/pull/<pr>/head without touching FETCH_HEAD, preserves intervening main commits, restamps, and commits as author bot', () => {
        const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-reland-git-')));
        scratchRoots.push(workspace);
        const remote = join(workspace, 'origin.git');
        const primary = join(workspace, 'primary');
        const dependabotWork = join(workspace, 'dependabot-work');
        const mainWork = join(workspace, 'main-work');

        const baseGitEnv: NodeJS.ProcessEnv = {
            ...githubAuthorizationGitEnv(),
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
        };
        delete baseGitEnv.GIT_AUTHOR_NAME;
        delete baseGitEnv.GIT_AUTHOR_EMAIL;
        delete baseGitEnv.GIT_COMMITTER_NAME;
        delete baseGitEnv.GIT_COMMITTER_EMAIL;
        const gitEnv: NodeJS.ProcessEnv = {
            ...baseGitEnv,
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.test',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.test',
        };
        const gitAt = (cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
            execFileSync('git', args, {
                cwd,
                encoding: 'utf8',
                env: { ...gitEnv, ...extraEnv },
            }).trim();

        // Initialize bare remote and primary checkout with base commit.
        execFileSync('git', ['init', '--bare', '-b', 'main', remote], { env: gitEnv });
        execFileSync('git', ['clone', remote, primary], { env: gitEnv });
        writeFixtureFile(primary, '.gitignore', '.agents/worktrees/\n');
        writeFixtureFile(primary, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n# base\n');
        writeFixtureFile(primary, 'README.md', 'Sourdaw\n');
        writeFixtureFile(primary, 'release/open-source-inventory.json', '{"lock":"base"}\n');
        gitAt(primary, ['add', '.']);
        gitAt(primary, ['commit', '-m', 'chore: initial base']);
        gitAt(primary, ['push', 'origin', 'main']);

        // Dependabot branches from base commit and bumps pnpm-lock.yaml; pushed as refs/pull/5432/head on remote.
        execFileSync('git', ['clone', remote, dependabotWork], { env: gitEnv });
        gitAt(dependabotWork, ['checkout', '-b', 'dependabot/npm_and_yarn/lodash-4.17.21']);
        writeFixtureFile(dependabotWork, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n# bumped lodash 4.17.21\n');
        gitAt(dependabotWork, ['add', 'pnpm-lock.yaml']);
        gitAt(dependabotWork, ['commit', '-m', 'Bump lodash from 4.17.20 to 4.17.21']);
        const dependabotHeadSha = gitAt(dependabotWork, ['rev-parse', 'HEAD']);
        gitAt(dependabotWork, ['push', 'origin', 'HEAD:refs/pull/5432/head']);

        // Intervening commit lands on origin/main after Dependabot branched.
        execFileSync('git', ['clone', remote, mainWork], { env: gitEnv });
        writeFixtureFile(mainWork, 'README.md', 'Sourdaw updated on main\n');
        gitAt(mainWork, ['add', 'README.md']);
        gitAt(mainWork, ['commit', '-m', 'docs: intervening main commit']);
        const interveningMainSha = gitAt(mainWork, ['rev-parse', 'HEAD']);
        gitAt(mainWork, ['push', 'origin', 'main']);

        const primaryFetchHeadPath = join(primary, '.git', 'FETCH_HEAD');

        const mapRemoteArgs = (args: string[]) => args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));

        const baseShellPort = shellPort(
            (command, args, options) => {
                expect(command).toBe('git');
                const output = execFileSync('git', mapRemoteArgs(args), {
                    cwd: options?.cwd ?? primary,
                    encoding: 'utf8',
                    env: { ...gitEnv, ...options?.env },
                });
                return options?.trim === false ? output : output.trim();
            },
            (command, args, options) => {
                expect(command).toBe('git');
                execFileSync('git', mapRemoteArgs(args), {
                    cwd: options?.cwd ?? primary,
                    encoding: 'utf8',
                    env: { ...gitEnv, ...options?.env },
                });
            },
            primary
        );

        const logs: string[] = [];
        const prepCalls: string[] = [];
        const integrationPort: RelandDependabotPort = {
            ...baseShellPort,
            openLanePort: {
                ...baseShellPort.openLanePort,
                fetchMain: () => {
                    baseShellPort.openLanePort.fetchMain();
                    // Place a sentinel FETCH_HEAD in primary after openLane's main fetch to verify
                    // fetchPullRequestHead's isolated fetch never mutates or clears it.
                    writeFileSync(primaryFetchHeadPath, 'sentinel-fetch-head\n');
                },
                log: (msg) => logs.push(msg),
            },
            inspectPullRequest: (prNumber) => {
                expect(prNumber).toBe(5432);
                return sampleDependabotPr({ headSha: dependabotHeadSha });
            },
            prepareRootNpm: (lanePath) => prepCalls.push(`prepRootNpm:${lanePath}`),
            prepareServerNpm: (lanePath) => prepCalls.push(`prepServerNpm:${lanePath}`),
            prepareCargo: (lanePath) => prepCalls.push(`prepCargo:${lanePath}`),
            restampDependencyBump: (lanePath) => {
                writeFixtureFile(lanePath, 'release/open-source-inventory.json', '{"lock":"bumped"}\n');
                return { ok: true, output: 'restamped: release/open-source-inventory.json\n' };
            },
            checkReleaseInventory: (lanePath) => {
                expect(readFileSync(join(lanePath, 'release/open-source-inventory.json'), 'utf8')).toBe(
                    '{"lock":"bumped"}\n'
                );
            },
            commitChanges: (lanePath, paths, subject) => {
                execFileSync('git', ['add', '--', ...paths], { cwd: lanePath, encoding: 'utf8', env: baseGitEnv });
                execFileSync('git', ['commit', '-m', subject], { cwd: lanePath, encoding: 'utf8', env: baseGitEnv });
                return execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
                    cwd: lanePath,
                    encoding: 'utf8',
                    env: baseGitEnv,
                }).trim();
            },
            log: (msg) => logs.push(msg),
        };

        const result = relandDependabotPr({ prNumber: 5432, model: 'glm-5.3', type: 'build' }, integrationPort);

        expect(result.branch).toBe('build/dependabot-5432-npm-and-yarn-lodash-4-17-21');
        expect(existsSync(result.lanePath)).toBe(true);

        // Intervening commit on main is preserved and Dependabot's bump is applied on top.
        expect(gitAt(result.lanePath, ['rev-parse', 'HEAD^'])).toBe(interveningMainSha);
        expect(readFileSync(join(result.lanePath, 'README.md'), 'utf8')).toBe('Sourdaw updated on main\n');
        expect(readFileSync(join(result.lanePath, 'pnpm-lock.yaml'), 'utf8')).toBe(
            'lockfileVersion: 9.0\n# bumped lodash 4.17.21\n'
        );
        expect(readFileSync(join(result.lanePath, 'release/open-source-inventory.json'), 'utf8')).toBe(
            '{"lock":"bumped"}\n'
        );

        // FETCH_HEAD was not touched in primary or created in the lane's git dir.
        expect(readFileSync(primaryFetchHeadPath, 'utf8')).toBe('sentinel-fetch-head\n');
        const laneGitDir = gitAt(result.lanePath, ['rev-parse', '--absolute-git-dir']);
        expect(existsSync(join(laneGitDir, 'FETCH_HEAD'))).toBe(false);

        // TOCTOU guard: mismatched expectedHeadSha fails closed.
        expect(() => baseShellPort.fetchPullRequestHead(result.lanePath, 5432, 'f'.repeat(40))).toThrow(
            new RegExp(`resolved to ${dependabotHeadSha}, expected ${'f'.repeat(40)}`)
        );

        // Author identity and conventional subject stamped and used on commit.
        expect(gitAt(result.lanePath, ['log', '-1', '--format=%s'])).toBe(
            'build(deps): bump lodash from 4.17.20 to 4.17.21'
        );
        expect(gitAt(result.lanePath, ['log', '-1', '--format=%an|%ae'])).toBe(
            `${AUTHOR_BOT_COMMIT_NAME}|${AUTHOR_BOT_COMMIT_EMAIL}`
        );
        expect(gitAt(result.lanePath, ['config', '--worktree', 'commit.gpgsign'])).toBe('false');
        expect(prepCalls).toEqual([`prepRootNpm:${result.lanePath}`]);
        expect(logs.join('\n')).toContain(result.commitSha);
        expect(logs.join('\n')).toContain('pnpm lane:publish');
        expect(logs.join('\n')).toContain('pnpm pr:supersede 5432');
    }, 20_000);
});
