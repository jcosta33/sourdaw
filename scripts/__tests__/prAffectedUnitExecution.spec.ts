import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    PLAN_FILE_NAME,
    makePlanContent,
    sealAffectedUnitPlan,
    type AffectedUnitOutcome,
    type AffectedUnitPlanManifest,
    type AffectedUnitReason,
} from '../prAffectedUnitContract';
import {
    AFFECTED_UNIT_EXECUTION_TITLE,
    AFFECTED_UNIT_MAX_WORKERS,
    AFFECTED_UNIT_RUNNER_TIMEOUT_MS,
    executeAffectedUnitPlan,
    spawnSyncAffectedUnitRunner,
    type AffectedUnitRunner,
    type AffectedUnitRunnerOptions,
    type AffectedUnitRunnerResult,
} from '../prAffectedUnitExecute';
import { manifestDigest } from '../prManifestDigest';

const BASE = '1'.repeat(40);
const ENGINES = { vitest: '5.1.0', vite: '8.3.8' };
const ALPHA = 'src/modules/Sample/__tests__/alpha.spec.ts';
const BETA = 'src/modules/Sample/__tests__/beta.spec.ts';
const GAMMA = 'src/modules/Sample/__tests__/gamma.spec.ts';
const EXCLUDED = 'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts';
const NESTED_COLLISION = 'src/evil-src/modules/Sample/__tests__/alpha.spec.ts';
const CASE_COLLISION = 'src/Evil-Src/modules/Sample/__tests__/Alpha.spec.ts';
const IGNORED = 'src/modules/Sample/__tests__/ignored.spec.ts';
const VITEST_EXCLUDED = 'src/node_modules/Sample/__tests__/excluded.spec.ts';
const SYMLINK_ALIAS_SPEC = 'src/alias-src/modules/Sample/__tests__/alpha.spec.ts';
const SYMLINK_TARGET_SPEC = 'shared/modules/Sample/__tests__/alpha.spec.ts';

type PlanIdentity = { base: string; head: string; checkout: string };

type RunnerCall = {
    command: string;
    args: readonly string[];
    options: AffectedUnitRunnerOptions;
};

const folders: string[] = [];

afterEach(() => {
    for (const folder of folders.splice(0)) {
        rmSync(folder, { recursive: true, force: true });
    }
});

function git(root: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GIT_TRACE2_EVENT: '0' },
    }).trim();
}

function temporaryGitRoot(rootName?: string): { root: string; head: string } {
    const base = mkdtempSync(join(tmpdir(), 'pr-affected-unit-exec-'));
    folders.push(base);
    const rootCandidate = rootName === undefined ? base : join(base, rootName);
    if (rootName !== undefined) {
        mkdirSync(rootCandidate);
    }
    const root = realpathSync(rootCandidate);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'ci@example.invalid');
    git(root, 'config', 'user.name', 'Affected unit execution test');
    writeFileSync(join(root, 'README.md'), '# fixture\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'base');
    return { root, head: git(root, 'rev-parse', 'HEAD') };
}

function writeSpec(root: string, path: string): void {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, 'export {};\n');
}

function temporaryDistinctCheckoutRoot(rootName?: string): { root: string; identity: PlanIdentity } {
    const { root, head: base } = temporaryGitRoot(rootName);
    writeFileSync(join(root, 'pull-request-head.txt'), 'pull request head\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'pull request head');
    const head = git(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'distinct-checkout.txt'), 'distinct checkout\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'distinct checkout');
    const checkout = git(root, 'rev-parse', 'HEAD');
    return { root, identity: { base, head, checkout } };
}

function identityFor(head: string): PlanIdentity {
    return { base: BASE, head, checkout: head };
}

function resolveIdentity(identity: string | PlanIdentity): PlanIdentity {
    return typeof identity === 'string' ? identityFor(identity) : identity;
}

function sealedPlan(
    identity: string | PlanIdentity,
    outcome: AffectedUnitOutcome,
    selectedSpecs: readonly string[] = [],
    reasons: readonly AffectedUnitReason[] = [],
    affectedCount?: number | null
): AffectedUnitPlanManifest {
    return sealAffectedUnitPlan(
        makePlanContent(outcome, reasons, selectedSpecs, resolveIdentity(identity), 5, ENGINES, affectedCount)
    );
}

function writePlan(root: string, manifest: AffectedUnitPlanManifest): void {
    writeFileSync(join(root, PLAN_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
}

function writeRawPlan(root: string, content: Record<string, unknown>): void {
    const body = withoutKey(content, 'digest');
    writeFileSync(join(root, PLAN_FILE_NAME), JSON.stringify({ ...body, digest: manifestDigest(body) }));
}

function withoutKey(content: Record<string, unknown>, key: string): Record<string, unknown> {
    return Object.fromEntries(Object.entries(content).filter(([entryKey]) => entryKey !== key));
}

function environmentFor(
    identity: string | PlanIdentity,
    overrides: Readonly<Record<string, string | undefined>> = {}
): Record<string, string | undefined> {
    const resolved = resolveIdentity(identity);
    return {
        BASE_SHA: resolved.base,
        HEAD_SHA: resolved.head,
        GITHUB_SHA: resolved.checkout,
        ...overrides,
    };
}

function createRunner(result: Partial<AffectedUnitRunnerResult> = {}): {
    runner: AffectedUnitRunner;
    calls: RunnerCall[];
} {
    const calls: RunnerCall[] = [];
    const runner: AffectedUnitRunner = (command, args, options) => {
        calls.push({ command, args: [...args], options });
        const runnerResult: AffectedUnitRunnerResult = {
            status: result.status === undefined ? 0 : result.status,
            signal: result.signal === undefined ? null : result.signal,
        };
        if (result.error !== undefined) {
            runnerResult.error = result.error;
        }
        return runnerResult;
    };
    return { runner, calls };
}

const echoSelectedSpecs = async (root: string, absoluteSpecs: readonly string[]): Promise<readonly string[]> =>
    absoluteSpecs.map((spec) => relative(root, spec).split(sep).join('/'));

describe('affected unit execution', () => {
    it('runs only the selected specs once with absolute argv and a bounded two-worker runner', async () => {
        const { root, head } = temporaryGitRoot();
        for (const spec of [ALPHA, BETA, GAMMA]) {
            writeSpec(root, spec);
        }
        writePlan(root, sealedPlan(head, 'affected', [ALPHA, BETA]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(
            root,
            environmentFor(head, { VITEST_MAX_WORKERS: '8' }),
            runner,
            echoSelectedSpecs
        );

        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        const call = calls[0];
        if (call === undefined) {
            throw new Error('expected one affected-unit runner call');
        }
        expect(call.command).toBe('pnpm');
        expect(call.args).toEqual(['test:run', resolve(root, ALPHA), resolve(root, BETA), '--maxWorkers=2']);
        expect(call.args).not.toContain(resolve(root, GAMMA));
        expect(call.args.slice(1, 3).every((argument) => isAbsolute(argument))).toBe(true);
        expect(call.options.cwd).toBe(root);
        expect(call.options.stdio).toBe('inherit');
        expect(call.options.shell).toBe(false);
        expect(call.options.timeout).toBe(AFFECTED_UNIT_RUNNER_TIMEOUT_MS);
        expect(call.options.timeout).toBe(25 * 60 * 1000);
        expect(call.options.env.VITEST_MAX_WORKERS).toBe(String(AFFECTED_UNIT_MAX_WORKERS));
        expect(call.options.env.VITEST_MAX_WORKERS).toBe('2');
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain(
            `::notice title=${AFFECTED_UNIT_EXECUTION_TITLE}::Selected 2 affected unit specs passed`
        );
        expect(result.annotations[0]).toContain('Shard 1/1');
        expect(result.summary).toContain('Required PR check');
        expect(result.summary).toContain('Shard 1/1');
        expect(result.summary).toContain('2 selected v1 unit specs from the sealed plan');
        expect(result.summary).toContain(
            'This is a selected run, not a full-suite result, and makes no coverage claim.'
        );
        expect(result.summary).toContain('the complete unit suite is covered by Nightly');
    });

    it('runs only the requested shard on a multi-shard plan and rejects invalid shard selection', async () => {
        const { root, head } = temporaryGitRoot();
        const specs = Array.from(
            { length: 121 },
            (_, index) => `src/modules/Sample/__tests__/shard-${String(index).padStart(3, '0')}.spec.ts`
        );
        for (const spec of specs) {
            writeSpec(root, spec);
        }
        const manifest = sealAffectedUnitPlan(
            makePlanContent('affected', [], specs, resolveIdentity(head), 121, ENGINES)
        );
        expect(manifest.shards).toHaveLength(2);
        writePlan(root, manifest);

        const shard2 = manifest.shards[1];
        if (shard2 === undefined) {
            throw new Error('expected shard 2');
        }
        const { runner, calls } = createRunner();
        const shard2Result = await executeAffectedUnitPlan(
            root,
            environmentFor(head, { AFFECTED_UNIT_SHARD: '2' }),
            runner,
            echoSelectedSpecs
        );
        expect(shard2Result.exitCode).toBe(0);
        expect(shard2Result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual([
            'test:run',
            ...shard2.specs.map((spec) => resolve(root, spec)),
            '--maxWorkers=2',
        ]);
        expect(shard2Result.summary).toContain('- **Shard:** Shard 2/2');
        expect(shard2Result.summary).toContain('121 selected v1 unit specs from the sealed plan');
        expect(shard2Result.annotations[0]).toContain('Shard 2/2');

        for (const omittedShard of [undefined, ''] as const) {
            const missingShard = createRunner();
            const missingResult = await executeAffectedUnitPlan(
                root,
                environmentFor(head, { AFFECTED_UNIT_SHARD: omittedShard }),
                missingShard.runner,
                echoSelectedSpecs
            );
            expect(missingShard.calls).toHaveLength(0);
            expect(missingResult.status).toBe('error');
            expect(missingResult.summary).toContain('- **Error:** `plan-shard-required`');
        }

        for (const badShard of ['0', '01', '-1', ' 1 ', '1e1', '3', 'abc', '1.5']) {
            const badRunner = createRunner();
            const badResult = await executeAffectedUnitPlan(
                root,
                environmentFor(head, { AFFECTED_UNIT_SHARD: badShard }),
                badRunner.runner,
                echoSelectedSpecs
            );
            expect(badRunner.calls, badShard).toHaveLength(0);
            expect(badResult.status, badShard).toBe('error');
            expect(badResult.summary, badShard).toContain('- **Error:** `plan-shard-invalid`');
        }

        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const emptyShardSingle = createRunner();
        const singleDefaultResult = await executeAffectedUnitPlan(
            root,
            environmentFor(head, { AFFECTED_UNIT_SHARD: '' }),
            emptyShardSingle.runner,
            echoSelectedSpecs
        );
        expect(singleDefaultResult.exitCode).toBe(0);
        expect(emptyShardSingle.calls).toHaveLength(1);
        expect(singleDefaultResult.summary).toContain('- **Shard:** Shard 1/1');

        const outOfRangeSingle = createRunner();
        const singleOutOfRangeResult = await executeAffectedUnitPlan(
            root,
            environmentFor(head, { AFFECTED_UNIT_SHARD: '2' }),
            outOfRangeSingle.runner,
            echoSelectedSpecs
        );
        expect(outOfRangeSingle.calls).toHaveLength(0);
        expect(singleOutOfRangeResult.status).toBe('error');
        expect(singleOutOfRangeResult.summary).toContain('- **Error:** `plan-shard-invalid`');
    });

    it('runs only the bounded selected subset for partial and states the omitted affected specs', async () => {
        const { root, head } = temporaryGitRoot();
        for (const spec of [ALPHA, BETA, GAMMA]) {
            writeSpec(root, spec);
        }
        writePlan(root, sealedPlan(head, 'partial', [ALPHA], [{ code: 'no-covering-spec', path: 'src/x.ts' }], 3));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['test:run', resolve(root, ALPHA), '--maxWorkers=2']);
        expect(calls[0]?.args).not.toContain(resolve(root, BETA));
        expect(calls[0]?.args).not.toContain(resolve(root, GAMMA));
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain(
            `::notice title=${AFFECTED_UNIT_EXECUTION_TITLE}::PARTIAL: 1 of 3 affected unit specs passed`
        );
        expect(result.annotations[0]).toContain('2 omitted');
        expect(result.annotations[0]).toContain('Nightly owns the complete unit suite');
        expect(result.summary).toContain('PARTIAL selected specs passed');
        expect(result.summary).toContain('- **Outcome:** `partial`');
        expect(result.summary).toContain('- **Complete affected set:** 3 v1 unit specs');
        expect(result.summary).toContain('- **Omitted affected specs:** 2 (not run in this job)');
        expect(result.summary).toContain('Nightly retains completeness');
        expect(result.summary).not.toContain('selected unit specs passed');
    });

    it('propagates a partial selected-test failure and keeps the omission visible', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(head, 'partial', [ALPHA], [{ code: 'no-covering-spec', path: 'src/x.ts' }], 3));
        const { runner, calls } = createRunner({ status: 7 });

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(calls).toHaveLength(1);
        expect(result.exitCode).toBe(7);
        expect(result.status).toBe('failure');
        expect(result.annotations[0]).toContain('PARTIAL: ran 1 of 3 affected unit specs');
        expect(result.annotations[0]).toContain('exit status 7');
        expect(result.annotations[0]).toContain('Nightly owns the complete unit suite');
        expect(result.summary).toContain('PARTIAL selected specs failed');
        expect(result.summary).toContain('2 affected specs were not run here');
        expect(result.summary).toContain('fails the Gate');
    });

    it('accepts a checkout whose base and pull-request head are distinct from git HEAD', async () => {
        const { root, identity } = temporaryDistinctCheckoutRoot();
        expect(new Set([identity.base, identity.head, identity.checkout]).size).toBe(3);
        expect(git(root, 'rev-parse', 'HEAD')).toBe(identity.checkout);
        expect(identity.checkout).not.toBe(identity.head);
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(identity, 'affected', [ALPHA]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(identity), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['test:run', resolve(root, ALPHA), '--maxWorkers=2']);
        expect(result.summary).toContain(`- **Base:** \`${identity.base}\``);
        expect(result.summary).toContain(`- **Head:** \`${identity.head}\``);
        expect(result.summary).toContain(`- **Checkout:** \`${identity.checkout}\``);
    });

    it.skipIf(process.platform === 'win32')(
        'canonicalizes a checkout root reached through a symlink for collection and runner filters',
        async () => {
            const { root, head } = temporaryGitRoot();
            writeSpec(root, ALPHA);
            writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
            const linkBase = mkdtempSync(join(tmpdir(), 'pr-affected-unit-exec-link-'));
            folders.push(linkBase);
            const symlinkedRoot = join(linkBase, 'symlinked-checkout');
            symlinkSync(root, symlinkedRoot, 'dir');
            expect(realpathSync(symlinkedRoot)).toBe(root);
            expect(resolve(symlinkedRoot, ALPHA)).not.toBe(resolve(root, ALPHA));
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(symlinkedRoot, environmentFor(head), runner);

            expect(result.exitCode).toBe(0);
            expect(result.status).toBe('success');
            expect(calls).toHaveLength(1);
            expect(calls[0]?.args).toEqual(['test:run', resolve(root, ALPHA), '--maxWorkers=2']);
            expect(calls[0]?.options.cwd).toBe(symlinkedRoot);
        },
        60_000
    );

    it('rejects malformed, empty, inconsistent and non-affected selections before any runner call', async () => {
        const sixSpecs = Array.from(
            { length: 6 },
            (_, index) => `src/modules/Sample/__tests__/overflow-${index}.spec.ts`
        ).sort();
        const malformedCases: { name: string; code: string; write: (root: string, head: string) => void }[] = [
            { name: 'missing manifest', code: 'plan-unreadable', write: () => {} },
            {
                name: 'invalid JSON',
                code: 'plan-invalid-json',
                write: (root) => writeFileSync(join(root, PLAN_FILE_NAME), '{'),
            },
            {
                name: 'non-object JSON',
                code: 'plan-invalid',
                write: (root) => writeFileSync(join(root, PLAN_FILE_NAME), '[]'),
            },
            {
                name: 'missing version',
                code: 'plan-version',
                write: (root, head) => {
                    writeRawPlan(root, withoutKey(sealedPlan(head, 'affected', [ALPHA]), 'version'));
                },
            },
            {
                name: 'version 1',
                code: 'plan-version',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), version: 1 });
                },
            },
            {
                name: 'version 2',
                code: 'plan-version',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), version: 2 });
                },
            },
            {
                name: 'unsupported version',
                code: 'plan-version',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), version: 4 });
                },
            },
            {
                name: 'affected missing shards',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), shards: [] });
                },
            },
            {
                name: 'non-affected non-empty shards',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'full'),
                        shards: [{ index: 1, specs: [ALPHA], estimatedMs: 1800 }],
                    });
                },
            },
            {
                name: 'duplicate spec across shards',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA, BETA]),
                        shards: [
                            { index: 1, specs: [ALPHA], estimatedMs: 1800 },
                            { index: 2, specs: [ALPHA, BETA], estimatedMs: 3600 },
                        ],
                    });
                },
            },
            {
                name: 'shard union mismatch with selectedSpecs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA, BETA]),
                        shards: [{ index: 1, specs: [ALPHA], estimatedMs: 1800 }],
                    });
                },
            },
            {
                name: 'non-positive shard estimatedMs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [ALPHA], estimatedMs: 0 }],
                    });
                },
            },
            {
                name: 'negative shard estimatedMs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [ALPHA], estimatedMs: -1 }],
                    });
                },
            },
            {
                name: 'non-integer shard estimatedMs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [ALPHA], estimatedMs: 1.5 }],
                    });
                },
            },
            {
                name: 'empty shard specs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [], estimatedMs: 1800 }],
                    });
                },
            },
            {
                name: 'wrong shard index',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 2, specs: [ALPHA], estimatedMs: 1800 }],
                    });
                },
            },
            {
                name: 'unsorted specs within shard',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA, BETA]),
                        shards: [{ index: 1, specs: [BETA, ALPHA], estimatedMs: 3600 }],
                    });
                },
            },
            {
                name: 'duplicate spec within one shard',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [ALPHA, ALPHA], estimatedMs: 3600 }],
                    });
                },
            },
            {
                name: 'out-of-union spec in shard',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        shards: [{ index: 1, specs: [BETA], estimatedMs: 1800 }],
                    });
                },
            },
            {
                name: 'more than 8 shards',
                code: 'plan-invalid',
                write: (root, head) => {
                    const nine = Array.from(
                        { length: 9 },
                        (_, idx) => `src/modules/Sample/__tests__/nine-${idx}.spec.ts`
                    ).sort();
                    const base = sealAffectedUnitPlan(
                        makePlanContent('affected', [], nine, resolveIdentity(head), 9, ENGINES)
                    );
                    writeRawPlan(root, {
                        ...base,
                        shards: nine.map((spec, idx) => ({ index: idx + 1, specs: [spec], estimatedMs: 1800 })),
                    });
                },
            },
            {
                name: 'unsupported outcome',
                code: 'plan-outcome-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), outcome: 'mystery' });
                },
            },
            {
                name: 'empty affected selection',
                code: 'plan-selection-empty',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedSpecs: [],
                        selectedCount: 0,
                        skippedCount: 5,
                        affectedCount: 0,
                    });
                },
            },
            {
                name: 'affected selectedCount mismatch',
                code: 'plan-selection-count-mismatch',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedCount: 2,
                        skippedCount: 3,
                        affectedCount: 2,
                    });
                },
            },
            {
                name: 'affected outcome with mismatched affectedCount',
                code: 'plan-affected-count-mismatch',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), affectedCount: 2 });
                },
            },
            {
                name: 'missing affectedCount',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, withoutKey(sealedPlan(head, 'affected', [ALPHA]), 'affectedCount'));
                },
            },
            {
                name: 'duplicate affected specs',
                code: 'plan-selection-duplicate',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedSpecs: [ALPHA, ALPHA],
                        selectedCount: 2,
                        skippedCount: 3,
                        affectedCount: 2,
                    });
                },
            },
            {
                name: 'unsorted affected specs',
                code: 'plan-selection-unsorted',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedSpecs: [BETA, ALPHA],
                        selectedCount: 2,
                        skippedCount: 3,
                        affectedCount: 2,
                    });
                },
            },
            {
                name: 'non-string affected spec',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedSpecs: [ALPHA, 7],
                        selectedCount: 2,
                        skippedCount: 3,
                        affectedCount: 2,
                    });
                },
            },
            {
                name: 'malformed selectedSpecs',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        selectedSpecs: 'src/x.spec.ts',
                    });
                },
            },
            {
                name: 'non-affected selection present',
                code: 'plan-selection-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'not-applicable'),
                        selectedSpecs: [ALPHA],
                        selectedCount: 1,
                        skippedCount: 4,
                    });
                },
            },
            {
                name: 'non-affected count non-zero',
                code: 'plan-selection-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'not-applicable'),
                        selectedCount: 4,
                        skippedCount: 1,
                    });
                },
            },
            {
                name: 'not-applicable affectedCount non-zero',
                code: 'plan-affected-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'not-applicable'),
                        affectedCount: 1,
                    });
                },
            },
            {
                name: 'partial missing affectedCount',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, withoutKey(sealedPlan(head, 'partial', [ALPHA], [], 2), 'affectedCount'));
                },
            },
            {
                name: 'partial null affectedCount',
                code: 'plan-affected-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'partial', [ALPHA], [], 2),
                        affectedCount: null,
                    });
                },
            },
            {
                name: 'partial affectedCount below selectedCount',
                code: 'plan-affected-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'partial', [ALPHA], [], 1),
                        affectedCount: 0,
                    });
                },
            },
            {
                name: 'partial empty selection',
                code: 'plan-selection-empty',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'partial', [ALPHA], [], 2),
                        selectedSpecs: [],
                        selectedCount: 0,
                        skippedCount: 5,
                    });
                },
            },
            {
                name: 'partial selectedCount mismatch',
                code: 'plan-selection-count-mismatch',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'partial', [ALPHA], [], 2),
                        selectedCount: 2,
                        skippedCount: 3,
                    });
                },
            },
            {
                name: 'full negative affectedCount',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'full'), affectedCount: -1 });
                },
            },
            {
                name: 'full non-null affectedCount',
                code: 'plan-affected-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'full'), affectedCount: 2 });
                },
            },
            {
                name: 'error non-integer affectedCount',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'error'), affectedCount: 1.5 });
                },
            },
            {
                name: 'affected skippedCount mismatch',
                code: 'plan-count-mismatch',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), skippedCount: 3 });
                },
            },
            {
                name: 'numeric totalUnitSpecs with null skippedCount',
                code: 'plan-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'affected', [ALPHA]), skippedCount: null });
                },
            },
            {
                name: 'affected selectedCount exceeds totalUnitSpecs',
                code: 'plan-count-invalid',
                write: (root, head) => {
                    const manifest = sealAffectedUnitPlan(
                        makePlanContent('affected', [], sixSpecs, resolveIdentity(head), 6, ENGINES)
                    );
                    writeRawPlan(root, { ...manifest, totalUnitSpecs: 5, skippedCount: 0 });
                },
            },
            {
                name: 'partial affectedCount exceeds totalUnitSpecs',
                code: 'plan-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, sealedPlan(head, 'partial', [ALPHA], [], 6));
                },
            },
            {
                name: 'affected with null totalUnitSpecs',
                code: 'plan-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'affected', [ALPHA]),
                        totalUnitSpecs: null,
                        skippedCount: null,
                    });
                },
            },
            {
                name: 'full with null totalUnitSpecs and numeric skippedCount',
                code: 'plan-count-invalid',
                write: (root, head) => {
                    writeRawPlan(root, {
                        ...sealedPlan(head, 'full'),
                        totalUnitSpecs: null,
                        skippedCount: 5,
                    });
                },
            },
            {
                name: 'malformed reasons',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, { ...sealedPlan(head, 'not-applicable'), reasons: 'none' });
                },
            },
            {
                name: 'missing engines',
                code: 'plan-invalid',
                write: (root, head) => {
                    writeRawPlan(root, withoutKey(sealedPlan(head, 'not-applicable'), 'engines'));
                },
            },
        ];

        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, BETA);

        for (const testCase of malformedCases) {
            rmSync(join(root, PLAN_FILE_NAME), { force: true });
            testCase.write(root, head);
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

            expect(result.exitCode, testCase.name).not.toBe(0);
            expect(result.status, testCase.name).toBe('error');
            expect(calls, testCase.name).toHaveLength(0);
            expect(result.annotations.join('\n'), testCase.name).toContain(
                `::error title=${AFFECTED_UNIT_EXECUTION_TITLE}::`
            );
            expect(result.summary, testCase.name).toContain(`- **Error:** \`${testCase.code}\``);
            expect(result.summary, testCase.name).toContain('no unit tests were run and no full suite was launched');
        }
    });

    it('rejects identity and digest mismatches before any runner call', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, BETA);
        const valid = sealedPlan(head, 'affected', [ALPHA]);
        const gitMismatch = sealAffectedUnitPlan(
            makePlanContent('affected', [], [ALPHA], { base: BASE, head, checkout: 'e'.repeat(40) }, 5, ENGINES)
        );

        const mismatches: {
            name: string;
            manifest: AffectedUnitPlanManifest;
            env: Record<string, string | undefined>;
            code: string;
        }[] = [
            {
                name: 'BASE_SHA mismatch',
                manifest: valid,
                env: environmentFor(head, { BASE_SHA: 'b'.repeat(40) }),
                code: 'plan-base-mismatch',
            },
            {
                name: 'HEAD_SHA mismatch',
                manifest: valid,
                env: environmentFor(head, { HEAD_SHA: 'c'.repeat(40) }),
                code: 'plan-head-mismatch',
            },
            {
                name: 'GITHUB_SHA mismatch',
                manifest: valid,
                env: environmentFor(head, { GITHUB_SHA: 'd'.repeat(40) }),
                code: 'plan-checkout-mismatch',
            },
            {
                name: 'git HEAD mismatch',
                manifest: gitMismatch,
                env: environmentFor(head, { GITHUB_SHA: 'e'.repeat(40) }),
                code: 'plan-checkout-mismatch',
            },
            {
                name: 'missing environment SHA',
                manifest: valid,
                env: environmentFor(head, { BASE_SHA: undefined }),
                code: 'plan-environment-invalid',
            },
        ];

        for (const mismatch of mismatches) {
            writePlan(root, mismatch.manifest);
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, mismatch.env, runner, echoSelectedSpecs);

            expect(result.exitCode, mismatch.name).not.toBe(0);
            expect(result.status, mismatch.name).toBe('error');
            expect(calls, mismatch.name).toHaveLength(0);
            expect(result.annotations.join('\n'), mismatch.name).toContain(mismatch.code);
            expect(result.summary, mismatch.name).toContain('no unit tests were run and no full suite was launched');
        }

        writeFileSync(join(root, PLAN_FILE_NAME), JSON.stringify({ ...valid, selectedSpecs: [BETA] }));
        const { runner, calls } = createRunner();
        const digestResult = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);
        expect(digestResult.exitCode).not.toBe(0);
        expect(digestResult.status).toBe('error');
        expect(calls).toHaveLength(0);
        expect(digestResult.annotations.join('\n')).toContain('plan-digest-mismatch');
        expect(digestResult.summary).toContain('no unit tests were run and no full suite was launched');
    });

    it('rejects unsafe, non-selectable, excluded and missing selected paths before any runner call', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, 'electron/__tests__/tool.spec.ts');
        writeSpec(root, 'scripts/__tests__/releaseProof.spec.ts');
        writeSpec(root, EXCLUDED);

        const cases: { path: string; code: string }[] = [
            { path: 'src/modules/Sample/__tests__/../../../../outside.spec.ts', code: 'spec-path-unsafe' },
            { path: resolve(root, 'outside.spec.ts'), code: 'spec-path-unsafe' },
            { path: 'src\\modules\\Sample\\__tests__\\backslash.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/colon.spec.ts:12', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/semi;colon.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/dollar$(x).spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/glob*.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/space name.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/nul\u0000name.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/__tests__/bell\u0007name.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample//__tests__/empty.spec.ts', code: 'spec-path-unsafe' },
            { path: 'src/modules/Sample/./__tests__/dot.spec.ts', code: 'spec-path-unsafe' },
            { path: '', code: 'spec-path-unsafe' },
            { path: 'electron/__tests__/tool.spec.ts', code: 'spec-not-selectable' },
            { path: 'scripts/__tests__/releaseProof.spec.ts', code: 'spec-not-selectable' },
            { path: EXCLUDED, code: 'spec-not-selectable' },
            { path: 'src/modules/Sample/__tests__/missing.spec.ts', code: 'spec-missing' },
        ];

        for (const testCase of cases) {
            writePlan(root, sealedPlan(head, 'affected', [testCase.path]));
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

            expect(calls, testCase.path).toHaveLength(0);
            expect(result.exitCode, testCase.path).not.toBe(0);
            expect(result.status, testCase.path).toBe('error');
            expect(result.annotations.join('\n'), testCase.path).toContain(testCase.code);
            expect(result.summary, testCase.path).toContain('no unit tests were run and no full suite was launched');
        }
    });

    it.skipIf(process.platform === 'win32')(
        'rejects symlinked selected files and paths that resolve outside the checkout',
        async () => {
            const { root, head } = temporaryGitRoot();
            writeSpec(root, ALPHA);
            const linked = 'src/modules/Sample/__tests__/linked.spec.ts';
            symlinkSync(join(root, ALPHA), join(root, linked));

            writePlan(root, sealedPlan(head, 'affected', [linked]));
            const linkRunner = createRunner();
            const linkResult = await executeAffectedUnitPlan(
                root,
                environmentFor(head),
                linkRunner.runner,
                echoSelectedSpecs
            );
            expect(linkRunner.calls).toHaveLength(0);
            expect(linkResult.exitCode).not.toBe(0);
            expect(linkResult.status).toBe('error');
            expect(linkResult.annotations.join('\n')).toContain('spec-symlink');

            const outside = mkdtempSync(join(tmpdir(), 'pr-affected-unit-outside-'));
            folders.push(outside);
            writeSpec(outside, 'outside.spec.ts');
            mkdirSync(join(root, 'src'), { recursive: true });
            symlinkSync(outside, join(root, 'src/escape'), 'dir');
            const escaping = 'src/escape/outside.spec.ts';

            writePlan(root, sealedPlan(head, 'affected', [escaping]));
            const outsideRunner = createRunner();
            const outsideResult = await executeAffectedUnitPlan(
                root,
                environmentFor(head),
                outsideRunner.runner,
                echoSelectedSpecs
            );
            expect(outsideRunner.calls).toHaveLength(0);
            expect(outsideResult.exitCode).not.toBe(0);
            expect(outsideResult.status).toBe('error');
            expect(outsideResult.annotations.join('\n')).toContain('spec-outside-checkout');
        }
    );

    it('fails closed on sibling path-prefix collisions instead of risking unselected collection', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, 'src/modules/Sample/__tests__/alpha.spec.tsx');
        writeSpec(root, 'src/modules/Sample/__tests__/beta.spec.ts');
        writeSpec(root, 'src/modules/Sample/__tests__/beta.spec.ts.d/other.spec.ts');

        const cases: { selected: string; collision: string }[] = [
            { selected: ALPHA, collision: 'alpha.spec.tsx' },
            { selected: BETA, collision: 'beta.spec.ts.d' },
        ];
        for (const testCase of cases) {
            writePlan(root, sealedPlan(head, 'affected', [testCase.selected]));
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

            expect(calls, testCase.collision).toHaveLength(0);
            expect(result.exitCode, testCase.collision).not.toBe(0);
            expect(result.status, testCase.collision).toBe('error');
            expect(result.annotations.join('\n'), testCase.collision).toContain('spec-prefix-collision');
            expect(result.annotations.join('\n'), testCase.collision).toContain(testCase.collision);
            expect(result.summary, testCase.collision).toContain(
                'no unit tests were run and no full suite was launched'
            );
        }

        writeSpec(root, GAMMA);
        writeFileSync(join(root, `${GAMMA}.bak`), 'not a collected spec\n');
        writePlan(root, sealedPlan(head, 'affected', [GAMMA]));
        const { runner, calls } = createRunner();
        const benignResult = await executeAffectedUnitPlan(root, environmentFor(head), runner);
        expect(benignResult.exitCode).toBe(0);
        expect(calls).toHaveLength(1);
    }, 60_000);

    it('fails closed when an unselected collected spec embeds a selected path under another directory', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, NESTED_COLLISION);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        const annotation = result.annotations.join('\n');
        expect(annotation).toContain('spec-prefix-collision');
        expect(annotation).toContain(ALPHA);
        expect(annotation).toContain(NESTED_COLLISION);
        expect(result.summary).toContain('no unit tests were run and no full suite was launched');
    }, 60_000);

    it('fails closed when a case-variant unselected spec embeds a selected path under another directory', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, CASE_COLLISION);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        const annotation = result.annotations.join('\n');
        expect(annotation).toContain('spec-prefix-collision');
        expect(annotation).toContain(ALPHA);
        expect(annotation).toContain(CASE_COLLISION);
        expect(result.summary).toContain('no unit tests were run and no full suite was launched');
    }, 60_000);

    it('allows two selected specs when one path embeds the other, passing both as arguments', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, NESTED_COLLISION);
        writePlan(root, sealedPlan(head, 'affected', [NESTED_COLLISION, ALPHA]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual([
            'test:run',
            resolve(root, NESTED_COLLISION),
            resolve(root, ALPHA),
            '--maxWorkers=2',
        ]);
    }, 60_000);

    it('accepts a gitignored selected spec because Vitest collects it', async () => {
        const { root, head } = temporaryGitRoot();
        writeFileSync(join(root, '.gitignore'), `${IGNORED}\n`);
        writeSpec(root, IGNORED);
        writePlan(root, sealedPlan(head, 'affected', [IGNORED]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['test:run', resolve(root, IGNORED), '--maxWorkers=2']);
        expect(result.annotations[0]).toContain(`::notice title=${AFFECTED_UNIT_EXECUTION_TITLE}::`);
    }, 60_000);

    it('fails closed on hosted Linux when an isolated guard shard has no AFFECTED_UNIT_ISOLATED_CONTEXT', async () => {
        const { root, head } = temporaryGitRoot();
        const guardSpec = 'scripts/__tests__/resourceGuardStorage.spec.ts';
        writeSpec(root, guardSpec);
        writePlan(root, sealedPlan(head, 'affected', [guardSpec]));
        const { runner, calls } = createRunner();
        let collectorCalled = false;
        const collector = async (): Promise<readonly string[]> => {
            collectorCalled = true;
            return [guardSpec];
        };

        const result = await executeAffectedUnitPlan(
            root,
            environmentFor(head, { GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux' }),
            runner,
            collector
        );

        expect(collectorCalled).toBe(false);
        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        expect(result.summary).toContain('- **Error:** `isolated-account-required`');
        expect(result.annotations[0]).toContain('isolated-account-required');
    });

    it('delegates to runIsolatedUnitShard affected-specs when AFFECTED_UNIT_ISOLATED_CONTEXT is provided', async () => {
        const { root, head } = temporaryGitRoot();
        const guardA = 'scripts/__tests__/resourceGuard.spec.ts';
        const guardB = 'scripts/__tests__/resourceGuardStorage.spec.ts';
        writeSpec(root, guardA);
        writeSpec(root, guardB);
        writePlan(root, sealedPlan(head, 'affected', [guardA, guardB]));
        const { runner, calls } = createRunner();
        const isolatedContext = join(root, '.agents/guard-storage-fixtures/unit-account-123.json');
        let collectorCalled = false;
        const collector = async (): Promise<readonly string[]> => {
            collectorCalled = true;
            return [guardA, guardB];
        };

        const result = await executeAffectedUnitPlan(
            root,
            environmentFor(head, {
                GITHUB_ACTIONS: 'true',
                RUNNER_OS: 'Linux',
                AFFECTED_UNIT_ISOLATED_CONTEXT: isolatedContext,
            }),
            runner,
            collector
        );

        expect(collectorCalled).toBe(false);
        expect(result.exitCode).toBe(0);
        expect(result.status).toBe('success');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.command).toBe(process.execPath);
        expect(calls[0]?.args).toEqual([
            resolve(root, 'scripts/runIsolatedUnitShard.ts'),
            'affected-specs',
            '--context',
            isolatedContext,
            '--specs',
            `${guardA},${guardB}`,
        ]);
        expect(calls[0]?.options.cwd).toBe(root);
    });

    it('rejects a selected spec that Vitest excludes from collection', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, VITEST_EXCLUDED);
        writePlan(root, sealedPlan(head, 'affected', [VITEST_EXCLUDED]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        const annotation = result.annotations.join('\n');
        expect(annotation).toContain('spec-not-collected');
        expect(annotation).toContain(VITEST_EXCLUDED);
        expect(result.summary).toContain('no unit tests were run and no full suite was launched');
    }, 60_000);

    it.skipIf(process.platform === 'win32')(
        'rejects an unselected spec collected through a symlinked directory alias',
        async () => {
            const { root, head } = temporaryGitRoot();
            writeSpec(root, ALPHA);
            writeSpec(root, SYMLINK_TARGET_SPEC);
            mkdirSync(join(root, 'src'), { recursive: true });
            symlinkSync(join(root, 'shared'), join(root, 'src/alias-src'), 'dir');
            writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, environmentFor(head), runner);

            expect(calls).toHaveLength(0);
            expect(result.exitCode).not.toBe(0);
            expect(result.status).toBe('error');
            const annotation = result.annotations.join('\n');
            expect(annotation).toContain('spec-prefix-collision');
            expect(annotation).toContain(SYMLINK_ALIAS_SPEC);
            expect(result.summary).toContain('no unit tests were run and no full suite was launched');
        },
        60_000
    );

    it('fails closed when Vitest collection throws', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const { runner, calls } = createRunner();
        const throwingCollector = async (): Promise<readonly string[]> => {
            throw new Error('collection exploded');
        };

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, throwingCollector);

        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        const annotation = result.annotations.join('\n');
        expect(annotation).toContain('spec-collection-failed');
        expect(annotation).toContain('collection exploded');
        expect(result.summary).toContain('no unit tests were run and no full suite was launched');
    });

    it('rejects a collector result with the selected count but the wrong spec', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writeSpec(root, BETA);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const { runner, calls } = createRunner();
        const wrongSpecCollector = async (): Promise<readonly string[]> => [BETA];

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, wrongSpecCollector);

        expect(calls).toHaveLength(0);
        expect(result.exitCode).not.toBe(0);
        expect(result.status).toBe('error');
        const annotation = result.annotations.join('\n');
        expect(annotation).toContain('spec-not-collected');
        expect(annotation).toContain(ALPHA);
    });

    it('runs no tests and exits non-zero for not-applicable without claiming a pass', async () => {
        const { root, head } = temporaryGitRoot();
        writePlan(root, sealedPlan(head, 'not-applicable', [], [{ code: 'outside-v1-scope', path: 'README.md' }]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(1);
        expect(result.status).toBe('not-applicable');
        expect(calls).toHaveLength(0);
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain(`::error title=${AFFECTED_UNIT_EXECUTION_TITLE}::not-applicable`);
        expect(result.annotations[0]).toContain('no unit tests were run');
        expect(result.annotations[0]).toContain('not a passing test result or affected success');
        expect(result.annotations[0]).toContain('Nightly owns the complete unit suite');
        expect(result.annotations[0]).toContain('record not-applicable');
        expect(result.summary).toContain('- **Tests run:** none');
        expect(result.summary).toContain('no v1 unit test coverage was selected');
        expect(result.summary).toContain('exits non-zero');
        expect(result.summary).toContain('not a passing test result or affected success');
        expect(result.summary).toContain('`outside-v1-scope`');
        expect(result.summary).not.toContain('selected unit specs passed');
    });

    it('fails closed for full without running tests or claiming an affected pass', async () => {
        const { root, head } = temporaryGitRoot();
        writePlan(
            root,
            sealedPlan(head, 'full', [], [{ code: 'selector-self-change', path: 'scripts/prAffectedUnitRules.ts' }])
        );
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(1);
        expect(result.status).toBe('full');
        expect(calls).toHaveLength(0);
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain('::error ');
        expect(result.annotations[0]).toContain('Full-unit selection required');
        expect(result.annotations[0]).toContain('runs no unit tests');
        expect(result.annotations[0]).toContain('not a passing affected-unit result');
        expect(result.annotations[0]).toContain('record it as full, not affected success');
        expect(result.annotations[0]).toContain('Nightly owns the complete unit suite');
        expect(result.summary).toContain('full-suite validation required (fail closed; Nightly coverage)');
        expect(result.summary).toContain('- **Tests run:** none');
        expect(result.summary).toContain('not a passing affected-unit result or affected success');
        expect(result.summary).toContain('the complete unit suite is covered by Nightly');
        expect(result.summary).toContain('`selector-self-change`');
        expect(result.summary).not.toContain('selected unit specs passed');
    });

    it('fails closed for an error outcome without launching tests or a full suite', async () => {
        const { root, head } = temporaryGitRoot();
        writePlan(root, sealedPlan(head, 'error', [], [{ code: 'scope-manifest-digest-mismatch' }]));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(1);
        expect(result.status).toBe('error');
        expect(calls).toHaveLength(0);
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain('::error ');
        expect(result.annotations[0]).toContain('Plan reported an error');
        expect(result.annotations[0]).toContain('no unit tests were run and no full suite was launched');
        expect(result.summary).toContain('plan error (fail closed)');
        expect(result.summary).toContain('- **Tests run:** none');
        expect(result.summary).toContain('no unit tests were run and no full suite was launched');
        expect(result.summary).toContain('`scope-manifest-digest-mismatch`');
        expect(result.summary).not.toContain('selected unit specs passed');
    });

    it('accepts an error outcome that records the complete affected count and fails closed', async () => {
        const { root, head } = temporaryGitRoot();
        writePlan(root, sealedPlan(head, 'error', [], [{ code: 'graph-selection-failed' }], 2));
        const { runner, calls } = createRunner();

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(result.exitCode).toBe(1);
        expect(result.status).toBe('error');
        expect(calls).toHaveLength(0);
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain('::error ');
        expect(result.annotations[0]).toContain('Plan reported an error');
        expect(result.annotations[0]).toContain('not a passing affected-unit result');
        expect(result.summary).toContain('`graph-selection-failed`');
        expect(result.summary).toContain('not a passing affected-unit result');
    });

    it('accepts pre-graph full, not-applicable and error plans without a plan rejection', async () => {
        const { root, head } = temporaryGitRoot();
        const identity = identityFor(head);

        for (const outcome of ['full', 'not-applicable', 'error'] as const) {
            writePlan(root, sealAffectedUnitPlan(makePlanContent(outcome, [], [], identity, null, ENGINES)));
            const { runner, calls } = createRunner();

            const result = await executeAffectedUnitPlan(root, environmentFor(identity), runner, echoSelectedSpecs);

            expect(result.exitCode, outcome).toBe(1);
            expect(result.status, outcome).toBe(outcome);
            expect(calls, outcome).toHaveLength(0);
            expect(result.summary, outcome).not.toContain('plan rejected (fail closed)');
            expect(result.annotations.join('\n'), outcome).not.toContain('Plan rejected');
        }
    });

    it('propagates a non-zero selected-test status and keeps the failure visible', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));
        const { runner, calls } = createRunner({ status: 7 });

        const result = await executeAffectedUnitPlan(root, environmentFor(head), runner, echoSelectedSpecs);

        expect(calls).toHaveLength(1);
        expect(result.exitCode).toBe(7);
        expect(result.status).toBe('failure');
        expect(result.annotations).toHaveLength(1);
        expect(result.annotations[0]).toContain(`::error title=${AFFECTED_UNIT_EXECUTION_TITLE}::`);
        expect(result.annotations[0]).toContain('exit status 7');
        expect(result.summary).toContain('selected specs failed');
        expect(result.summary).toContain('exit status 7');
        expect(result.summary).toContain(
            'This required job fails and fails the Gate; no full suite ran and no coverage claim is made.'
        );
        expect(result.summary).not.toContain('selected unit specs passed');
    });

    it('fails visibly when the runner reports a spawn error, signal or timeout', async () => {
        const { root, head } = temporaryGitRoot();
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(head, 'affected', [ALPHA]));

        const spawnError = Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' });
        const spawnRunner = createRunner({ status: null, error: spawnError });
        const spawnResult = await executeAffectedUnitPlan(
            root,
            environmentFor(head),
            spawnRunner.runner,
            echoSelectedSpecs
        );
        expect(spawnRunner.calls).toHaveLength(1);
        expect(spawnResult.exitCode).not.toBe(0);
        expect(spawnResult.status).toBe('failure');
        expect(spawnResult.annotations.join('\n')).toContain('spawn pnpm ENOENT');
        expect(spawnResult.summary).toContain('could not complete');

        const signalRunner = createRunner({ status: null, signal: 'SIGTERM' });
        const signalResult = await executeAffectedUnitPlan(
            root,
            environmentFor(head),
            signalRunner.runner,
            echoSelectedSpecs
        );
        expect(signalRunner.calls).toHaveLength(1);
        expect(signalResult.exitCode).not.toBe(0);
        expect(signalResult.status).toBe('failure');
        expect(signalResult.annotations.join('\n')).toContain('SIGTERM');

        const timeoutError = Object.assign(new Error('spawnSync pnpm ETIMEDOUT'), {
            code: 'ETIMEDOUT',
        });
        const timeoutRunner = createRunner({ status: null, error: timeoutError });
        const timeoutResult = await executeAffectedUnitPlan(
            root,
            environmentFor(head),
            timeoutRunner.runner,
            echoSelectedSpecs
        );
        expect(timeoutRunner.calls).toHaveLength(1);
        expect(timeoutResult.exitCode).not.toBe(0);
        expect(timeoutResult.status).toBe('failure');
        expect(timeoutResult.annotations.join('\n')).toContain('timed out');
    });

    it('returns the spawn timeout error when a real child outlives a short timeout', () => {
        const result = spawnSyncAffectedUnitRunner(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
            cwd: process.cwd(),
            stdio: 'inherit',
            env: process.env,
            timeout: 250,
            shell: false,
        });

        const error = result.error;
        expect(error).toBeInstanceOf(Error);
        expect(error !== undefined && 'code' in error ? error.code : undefined).toBe('ETIMEDOUT');
        expect(result.status).not.toBe(0);
    });
});

describe.skipIf(process.platform === 'win32')('affected unit execution CLI', () => {
    it('propagates the child exit status and passes absolute selected specs as argv on PATH', () => {
        const { root, identity } = temporaryDistinctCheckoutRoot('root with space');
        writeSpec(root, ALPHA);
        writePlan(root, sealedPlan(identity, 'affected', [ALPHA]));

        const fakeBin = mkdtempSync(join(tmpdir(), 'pr-affected-unit-pnpm-'));
        folders.push(fakeBin);
        const capture = join(fakeBin, 'capture.txt');
        const fakePnpm = join(fakeBin, 'pnpm');
        writeFileSync(
            fakePnpm,
            [
                '#!/bin/sh',
                '{',
                '  printf \'arg:%s\\n\' "$@"',
                '  printf \'workers:%s\\n\' "$VITEST_MAX_WORKERS"',
                '} > "$FAKE_PNPM_CAPTURE"',
                'exit 7',
                '',
            ].join('\n')
        );
        chmodSync(fakePnpm, 0o755);
        const summary = join(fakeBin, 'summary.md');

        const result = spawnSync(process.execPath, [resolve('scripts/prAffectedUnitExecute.ts')], {
            cwd: root,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_TRACE2_EVENT: '0',
                PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
                BASE_SHA: identity.base,
                HEAD_SHA: identity.head,
                GITHUB_SHA: identity.checkout,
                GITHUB_STEP_SUMMARY: summary,
                FAKE_PNPM_CAPTURE: capture,
            },
        });

        expect(result.status, result.stderr).toBe(7);
        expect(result.stdout).toContain(`::error title=${AFFECTED_UNIT_EXECUTION_TITLE}::`);
        expect(readFileSync(capture, 'utf8').trimEnd().split('\n')).toEqual([
            'arg:test:run',
            `arg:${resolve(root, ALPHA)}`,
            'arg:--maxWorkers=2',
            'workers:2',
        ]);
        const summaryText = readFileSync(summary, 'utf8');
        expect(summaryText).toContain('selected specs failed');
        expect(summaryText).toContain('no coverage claim is made');
    }, 60_000);
});
