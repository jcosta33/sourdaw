import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';

import { prUnitTestDurationsMs } from './prUnitTestDurations.ts';
import { unitCoverageShardCount } from './unitCoveragePaths.ts';

import type { BaseSequencer, TestSpecification, Vitest } from 'vitest/node';

export const PR_UNIT_COVERAGE_SHARD_ENV = 'SOURDAW_PR_UNIT_COVERAGE_SHARD';

/** Reserve one shard for the long Agent acceptance corpus before allocating other specs. */
const AGENT_ACCEPTANCE_PATH = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
/** Use the hosted median non-test cost per file so unmeasured suites still consume capacity. */
const BASE_SPEC_COST_MS = 1_800;

type Shard = {
    specs: TestSpecification[];
    costMs: number;
    unmeasuredCount: number;
};

function compareKeys(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

function lightestShard(shards: Shard[]): Shard {
    return shards.reduce((lightest, shard) => (shard.costMs < lightest.costMs ? shard : lightest));
}

function placeUnmeasuredSpecs(shards: Shard[], specs: TestSpecification[]): void {
    for (let index = 0; index < specs.length; index += 1) {
        const shard = lightestShard(shards);
        shard.costMs += BASE_SPEC_COST_MS;
        shard.unmeasuredCount += 1;
    }

    // Start with equal path-hash ranges and move only the overflow from ranges over budget.
    const rangeSize = Math.floor(specs.length / shards.length);
    const remainder = specs.length % shards.length;
    let start = 0;
    const overflow = shards.flatMap((shard, index) => {
        const end = start + rangeSize + (index < remainder ? 1 : 0);
        const range = specs.slice(start, end);
        start = end;
        const keptCount = Math.min(range.length, shard.unmeasuredCount);
        shard.specs.push(...range.slice(0, keptCount));
        shard.unmeasuredCount -= keptCount;
        return range.slice(keptCount);
    });

    let offset = 0;
    for (const shard of shards) {
        const end = offset + shard.unmeasuredCount;
        shard.specs.push(...overflow.slice(offset, end));
        offset = end;
    }
}

function partitionSpecs(root: string, files: TestSpecification[]): Shard[] {
    const candidates = files.map((spec) => {
        const path = relative(root, spec.moduleId).replaceAll(sep, '/');
        const key = [path, spec.project.name, spec.pool, spec.taskId].join('\0');
        return { spec, path, key, durationMs: prUnitTestDurationsMs.get(path) ?? 0 };
    });

    const matches = candidates.filter(({ path }) => path === AGENT_ACCEPTANCE_PATH);
    const [agent] = matches;
    if (agent === undefined || matches.length !== 1) {
        throw new Error(`PR unit coverage requires exactly one Agent acceptance spec, found ${matches.length}`);
    }

    const shards = Array.from({ length: unitCoverageShardCount - 1 }, (): Shard => ({
        specs: [],
        costMs: 0,
        unmeasuredCount: 0,
    }));
    shards.push({ specs: [agent.spec], costMs: BASE_SPEC_COST_MS + agent.durationMs, unmeasuredCount: 0 });
    const rest = candidates.filter((candidate) => candidate !== agent);
    const measured = rest
        .filter(({ durationMs }) => durationMs > 0)
        .sort((left, right) => right.durationMs - left.durationMs || compareKeys(left.key, right.key));
    for (const { spec, durationMs } of measured) {
        const shard = lightestShard(shards);
        shard.specs.push(spec);
        shard.costMs += BASE_SPEC_COST_MS + durationMs;
    }

    const unmeasured = rest.filter(({ durationMs }) => durationMs === 0);
    const hashedUnmeasured = unmeasured.map(({ key, path, spec }) => ({
        key,
        spec,
        hash: createHash('sha1').update(`/${path}`).digest('hex'),
    }));
    const unmeasuredByPathHash = hashedUnmeasured.toSorted(
        (left, right) => compareKeys(left.hash, right.hash) || compareKeys(left.key, right.key)
    );
    const unmeasuredSpecs = unmeasuredByPathHash.map(({ spec }) => spec);
    placeUnmeasuredSpecs(shards, unmeasuredSpecs);
    return shards;
}

export function createPrUnitCoverageSequencer(DefaultSequencer: typeof BaseSequencer): typeof BaseSequencer {
    return class PrUnitCoverageSequencer extends DefaultSequencer {
        private readonly shardIndex: number;

        constructor(context: Vitest) {
            super(context);
            const shard = context.config.shard;
            if (
                shard === undefined ||
                shard.count !== unitCoverageShardCount ||
                !Number.isInteger(shard.index) ||
                shard.index < 1 ||
                shard.index > unitCoverageShardCount
            ) {
                throw new Error(`PR unit coverage requires one of ${unitCoverageShardCount} shards`);
            }
            this.shardIndex = shard.index;
        }

        override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
            const shards = partitionSpecs(this.ctx.config.root, files);
            const shard = shards[this.shardIndex - 1];
            if (shard === undefined) {
                throw new Error(`PR unit coverage did not produce shard ${this.shardIndex}`);
            }
            return Promise.resolve(shard.specs);
        }
    };
}
