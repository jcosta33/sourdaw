import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';

import { prUnitTestDurationsMs } from './prUnitTestDurations.ts';
import { git, parseChangedRecords } from './prValidationScopeCheckout.ts';
import { unitCoverageShardCount } from './unitCoveragePaths.ts';

import type { BaseSequencer, TestSpecification, Vitest } from 'vitest/node';

export const PR_UNIT_COVERAGE_SHARD_ENV = 'SOURDAW_PR_UNIT_COVERAGE_SHARD';
export const PR_UNIT_COVERAGE_SOURCE_HEAD_ENV = 'SOURDAW_PR_UNIT_COVERAGE_SOURCE_HEAD';

const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const UNIT_SPEC = /^src\/(?:[\w-]+\/)*__tests__\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/u;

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

function specPath(root: string, spec: TestSpecification): string {
    return relative(root, spec.moduleId).replaceAll(sep, '/');
}

function partitionSpecs(root: string, files: TestSpecification[]): Shard[] {
    const candidates = files.map((spec) => {
        const path = specPath(root, spec);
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

async function affectedUnitPaths(root: string, sourceHead: string): Promise<Set<string> | undefined> {
    if (!COMMIT_ID.test(sourceHead)) {
        return undefined;
    }
    try {
        const [checkout, firstParent, candidateHead, ...extraParents] = git(root, [
            'rev-list',
            '--parents',
            '-n',
            '1',
            'HEAD',
        ])
            .trim()
            .split(' ');
        if (
            checkout !== sourceHead ||
            firstParent === undefined ||
            candidateHead === undefined ||
            extraParents.length > 0 ||
            !COMMIT_ID.test(firstParent) ||
            !COMMIT_ID.test(candidateHead) ||
            git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=normal']) !== '' ||
            git(root, ['replace', '--list']) !== ''
        ) {
            return undefined;
        }
        const revisions = [firstParent, checkout, '--'];
        const diff = git(root, ['diff', '--no-ext-diff', '--name-status', '-z', '--find-renames', ...revisions]);
        const records = parseChangedRecords(diff);
        if (
            records.some(({ path, status }) => status !== 'M' || !UNIT_SPEC.test(path)) ||
            git(root, ['diff', '--no-ext-diff', '--summary', ...revisions]) !== ''
        ) {
            return undefined;
        }

        // The isolation bootstrap loads this sequencer before the private checkout has dependencies.
        const { planPrLint } = await import('./prLintScope.ts');
        const plan = planPrLint(root, candidateHead, { checkout, firstParent, diff });
        const paths = records.map(({ path }) => path).sort();
        if (
            plan.mode === 'files' &&
            plan.checkout === checkout &&
            plan.files.length === paths.length &&
            paths.every((path, index) => plan.files[index] === path)
        ) {
            return new Set(paths);
        }
    } catch {
        console.warn('PR unit coverage: unable to classify the integration delta. Using normal dispatch.');
        return undefined;
    }
    return undefined;
}

export function createPrUnitCoverageSequencer(DefaultSequencer: typeof BaseSequencer): typeof BaseSequencer {
    return class PrUnitCoverageSequencer extends DefaultSequencer {
        private readonly shardIndex: number;
        private readonly sourceHead = process.env[PR_UNIT_COVERAGE_SOURCE_HEAD_ENV];
        private affectedPaths: Set<string> | undefined;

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
            if (this.sourceHead !== undefined) {
                context.config.env = { ...context.config.env, [PR_UNIT_COVERAGE_SOURCE_HEAD_ENV]: '' };
            }
        }

        override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
            const { root, coverage, watch } = this.ctx.config;
            const { sourceHead } = this;
            this.affectedPaths = undefined;
            if (sourceHead !== undefined && coverage.enabled && coverage.provider === 'istanbul' && !watch) {
                const affected = await affectedUnitPaths(root, sourceHead);
                if (affected !== undefined) {
                    const collected = new Set(files.map((spec) => specPath(root, spec)));
                    if ([...affected].every((path) => collected.has(path))) {
                        this.affectedPaths = affected;
                    }
                }
            }
            const shards = partitionSpecs(this.ctx.config.root, files);
            const shard = shards[this.shardIndex - 1];
            if (shard === undefined) {
                throw new Error('PR unit coverage requires one of six shards');
            }
            return shard.specs;
        }

        override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
            const sorted = await super.sort(files);
            const affected = this.affectedPaths;
            const project = sorted[0]?.project;
            if (affected === undefined || project === undefined) {
                return sorted;
            }
            if (sorted.some((spec) => spec.project !== project || spec.pool !== 'forks') || project.config.bail) {
                return sorted;
            }
            const isAffected = (spec: TestSpecification): boolean => affected.has(specPath(this.ctx.config.root, spec));
            const first = sorted.filter(isAffected);
            if (first.length === 0) {
                return sorted;
            }

            // Vitest serializes the project config after sorting, as each fork starts.
            project.config.bail = 1;
            console.info(
                `PR unit coverage: shard ${this.shardIndex} prioritizes ${first.length} of ${sorted.length} specs with bail enabled`
            );
            return [...first, ...sorted.filter((spec) => !isAffected(spec))];
        }
    };
}
