import { spawnSync } from 'node:child_process';

import { beforeAll, describe, expect, it } from 'vitest';

import { appendUnitShardExclusions } from '../vitestUnitShardExclusions';

const agentSpec = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
const decoy = 'scripts/__tests__/agentSystemAcceptance.spec.ts';
const largestMovableSpec = 'scripts/__tests__/oxlintPluginMigration.spec.ts';
const secondLargestMovableSpec = 'src/modules/AiRuntime/__tests__/mixRecipeRenderLaw.spec.ts';
const coverageArgs = appendUnitShardExclusions([
    '--shard=1/6',
    '--coverage',
    '--exclude=scripts/__tests__/resourceGuardStorage.spec.ts',
    '--exclude=scripts/__tests__/resourceGuard.spec.ts',
    '--exclude=scripts/__tests__/resourceGuardShowOutput.spec.ts',
]);

type Partitions = { native: string[][]; configured: string[][] };
type Probe = {
    repository: Partitions;
    decoy: Partitions;
    weighted: Partitions;
    reordered: string[][];
    withNewSpec: string[][];
    workerMarker: string;
    missing: string | null;
    duplicate: string | null;
    invalidTopology: Array<string | null>;
};

function probeConfiguredShard(): Probe {
    // Collection and membership only. This uses the installed Vitest's Vite config and dispatch API.
    const result = spawnSync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `
            import { relative, resolve } from 'node:path';
            import { BaseSequencer, createVitest, parseCLI } from 'vitest/node';

            const [args, agentPath, decoyPath, largest, secondLargest] = JSON.parse(process.argv[1]);
            // Vitest normalizes command-line exclusions after parseCLI so they append to config exclusions.
            const { options: { exclude, ...options } } = parseCLI(['vitest', 'run', ...args]);
            const context = await createVitest({ ...options, cliExclude: exclude, watch: false, run: true });
            try {
                const files = await context.getRelevantTestSpecifications();
                const root = context.config.root;
                const agent = files.find(({ moduleId }) => relative(root, moduleId) === agentPath);
                if (!agent) throw new Error('the repository corpus must contain the Agent acceptance spec');

                const configured = context.config.sequence.sequencer;
                const partitions = async (Sequencer, candidates) => {
                    const result = [];
                    const originals = new Set(candidates);
                    for (const index of [1, 2, 3, 4, 5, 6]) {
                        context.config.shard = { index, count: 6 };
                        const shard = await new Sequencer(context).shard(candidates);
                        if (shard.some((spec) => !originals.has(spec))) {
                            throw new Error('the sequencer replaced a collected specification object');
                        }
                        result.push(shard.map(({ moduleId, project }) => {
                            const path = relative(root, moduleId);
                            return project.name ? project.name + ':' + path : path;
                        }));
                    }
                    return result;
                };
                const compare = async (candidates) => ({
                    native: await partitions(BaseSequencer, candidates),
                    configured: await partitions(configured, candidates),
                });
                const fixture = (path, project = '') => ({
                    moduleId: resolve(root, path),
                    project: { name: project },
                    pool: 'forks',
                    taskId: project + ':' + path,
                });
                const peer = (index) => fixture('scripts/__tests__/fixture' + index + '.spec.ts');
                const withDecoy = [agent, fixture(decoyPath), peer(0), peer(1), peer(2), peer(3)];
                const weighted = [
                    agent,
                    fixture(largest),
                    fixture(secondLargest, 'first'),
                    fixture(secondLargest, 'second'),
                    ...Array.from({ length: 600 }, (_, index) => peer(index)),
                    fixture('scripts/__tests__/fixture1.spec.ts', 'other'),
                ];
                const errorFor = async (candidates, topology) => {
                    context.config.shard = topology;
                    try {
                        await new configured(context).shard(candidates);
                        return null;
                    } catch (error) {
                        return error.message;
                    }
                };

                const result = {
                    repository: await compare(files),
                    decoy: await compare(withDecoy),
                    weighted: await compare(weighted),
                    reordered: await partitions(configured, [...weighted].reverse()),
                    withNewSpec: await partitions(configured, [...weighted, peer(600)]),
                    workerMarker: context.config.env?.SOURDAW_PR_UNIT_COVERAGE_SHARD,
                    missing: await errorFor(withDecoy.slice(1), { index: 1, count: 6 }),
                    duplicate: await errorFor([...withDecoy, agent], { index: 1, count: 6 }),
                    invalidTopology: [],
                };
                for (const topology of [
                    undefined,
                    { index: 1, count: 4 },
                    { index: 0, count: 6 },
                    { index: 7, count: 6 },
                    { index: 1.5, count: 6 },
                ]) {
                    result.invalidTopology.push(await errorFor(withDecoy, topology));
                }
                process.stdout.write(JSON.stringify(result));
            } finally {
                await context.close();
            }
            `,
            JSON.stringify([coverageArgs, agentSpec, decoy, largestMovableSpec, secondLargestMovableSpec]),
        ],
        {
            env: { ...process.env, SOURDAW_PR_UNIT_COVERAGE_SHARD: '1' },
            encoding: 'utf8',
            timeout: 20_000,
            maxBuffer: 4 * 1024 * 1024,
        }
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
}

describe('PR unit coverage sequencer', () => {
    let result: Probe;

    beforeAll(() => {
        result = probeConfiguredShard();
    }, 25_000);

    it('keeps the full collected corpus with limited changes to existing assignments', () => {
        const { native, configured } = result.repository;
        expect(configured.flat().toSorted()).toEqual(native.flat().toSorted());
        const existingShards = new Map(native.flatMap((files, index) => files.map((path) => [path, index] as const)));
        const moved = configured.flatMap((files, index) => files.filter((path) => existingShards.get(path) !== index));
        expect(moved.length).toBeLessThan(native.flat().length / 10);
        expect(configured.map((files) => files.includes(agentSpec))).toEqual([false, false, false, false, false, true]);
    });

    it('leaves space for expensive specs and distributes ordinary ones across available shards', () => {
        const { native, configured } = result.weighted;
        expect(configured.flat().toSorted()).toEqual(native.flat().toSorted());
        expect(configured[0]).toEqual([largestMovableSpec]);
        expect(configured[1]).toContain('first:' + secondLargestMovableSpec);
        expect(configured[2]).toContain('second:' + secondLargestMovableSpec);
        expect(configured[5]).toEqual([agentSpec]);
        const [fourth = 0, fifth = 0] = configured
            .slice(3, 5)
            .map((files) => files.filter((path) => path.includes('/fixture')).length);
        expect(fourth).toBeGreaterThan(100);
        expect(fifth).toBeGreaterThan(100);
        expect(Math.abs(fourth - fifth)).toBeLessThanOrEqual(1);
    });

    it('keeps assignments stable across collection order and limits movement when an ordinary spec is added', () => {
        const { configured } = result.weighted;
        expect(result.reordered).toEqual(configured);
        const added = 'scripts/__tests__/fixture600.spec.ts';
        expect(result.withNewSpec.flat().toSorted()).toEqual([...configured.flat(), added].sort());
        const previousShards = new Map(
            configured.flatMap((files, index) => files.map((path) => [path, index] as const))
        );
        const moved = result.withNewSpec.flatMap((files, index) =>
            files.filter((path) => path !== added && previousShards.get(path) !== index)
        );
        expect(moved.length).toBeLessThanOrEqual(12);
    });

    it('pins only the Agent spec at the exact repository path', () => {
        const { native, configured } = result.decoy;
        expect(configured.flat().toSorted()).toEqual(native.flat().toSorted());
        expect(configured[5]).toEqual([agentSpec]);
    });

    it('keeps the activation marker out of worker subprocesses', () => {
        expect(result.workerMarker).toBe('');
    });

    it('rejects an omitted or ambiguous exact Agent spec', () => {
        expect(result.missing).toBe('PR unit coverage requires exactly one Agent acceptance spec, found 0');
        expect(result.duplicate).toBe('PR unit coverage requires exactly one Agent acceptance spec, found 2');
    });

    it('rejects missing, out-of-range, fractional, and non-six shard topology', () => {
        expect(result.invalidTopology).toEqual(Array(5).fill('PR unit coverage requires one of six shards'));
    });
});
