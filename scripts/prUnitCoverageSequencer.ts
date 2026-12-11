import { resolve } from 'node:path';

import { unitCoverageShardCount } from './unitCoveragePaths.ts';

import type { BaseSequencer, TestSpecification, Vitest } from 'vitest/node';

export const PR_UNIT_COVERAGE_SHARD_ENV = 'SOURDAW_PR_UNIT_COVERAGE_SHARD';

const agentAcceptanceSpec = 'src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts';
// Hosted coverage runs 48671694695 and 48666329631 place these costs on shard four.
const balancedSpecs = [
    'scripts/__tests__/laneAdoption.spec.ts',
    'scripts/__tests__/lintQualityIntegration.spec.ts',
    'src/modules/AiRuntime/useCases/__tests__/refinementValueBinding.spec.ts',
];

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
                throw new Error('PR unit coverage requires one of six shards');
            }
            this.shardIndex = shard.index;
        }

        override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
            const defaultFiles = await super.shard(files);
            const agentPath = resolve(this.ctx.config.root, agentAcceptanceSpec);
            const matches = files.filter(({ moduleId }) => moduleId === agentPath);
            const [agent] = matches;
            if (agent === undefined || matches.length !== 1) {
                throw new Error(`PR unit coverage requires exactly one Agent acceptance spec, found ${matches.length}`);
            }

            const balancedPaths = new Set(balancedSpecs.map((path) => resolve(this.ctx.config.root, path)));
            const pinned = files.filter(({ moduleId }) => balancedPaths.has(moduleId));
            const retained = defaultFiles.filter(
                (spec) =>
                    (spec !== agent || this.shardIndex === unitCoverageShardCount) &&
                    (!balancedPaths.has(spec.moduleId) || this.shardIndex === 1)
            );
            if (this.shardIndex === 1) {
                retained.push(...pinned.filter((spec) => !defaultFiles.includes(spec)));
            }
            if (this.shardIndex === unitCoverageShardCount && !defaultFiles.includes(agent)) {
                retained.push(agent);
            }
            return retained;
        }
    };
}
