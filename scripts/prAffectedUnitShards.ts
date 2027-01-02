import { isIsolatedAccountUnitSpec } from './isolatedUnitSpecs.ts';
import { prUnitTestDurationsMs } from './prUnitTestDurations.ts';

export const BASE_UNIT_SPEC_COST_MS = 1_800;
export const MAX_AFFECTED_UNIT_SHARDS = 8;
export const SINGLE_SHARD_MAX_SPECS = 120;
export const TARGET_AFFECTED_UNIT_SHARD_MS = SINGLE_SHARD_MAX_SPECS * BASE_UNIT_SPEC_COST_MS;
export const DEDICATED_AFFECTED_UNIT_SHARD_MS = 60_000;

export type AffectedUnitShard = {
    index: number;
    specs: string[];
    estimatedMs: number;
};

export type ShardSelection = {
    shardIndex: number;
    shardCount: number;
    specs: string[];
};

type SpecCost = {
    spec: string;
    costMs: number;
};

type MutableBin = {
    specs: string[];
    estimatedMs: number;
};

export function compareText(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    return left > right ? 1 : 0;
}

export function estimateAffectedUnitSpecCostMs(spec: string): number {
    const measured = prUnitTestDurationsMs.get(spec);
    if (measured === undefined || !Number.isFinite(measured) || measured <= 0) {
        return BASE_UNIT_SPEC_COST_MS;
    }
    return Math.max(1, Math.ceil(measured));
}

export function estimateAffectedUnitCostMs(selectedSpecs: readonly string[]): number {
    let total = 0;
    for (const spec of selectedSpecs) {
        total += estimateAffectedUnitSpecCostMs(spec);
    }
    return total;
}

function compareSpecCostDesc(left: SpecCost, right: SpecCost): number {
    return right.costMs - left.costMs || compareText(left.spec, right.spec);
}

function packIntoBins(items: readonly SpecCost[], binCount: number): MutableBin[] {
    const bins: MutableBin[] = Array.from({ length: binCount }, () => ({ specs: [], estimatedMs: 0 }));
    for (const item of items) {
        let target = bins[0];
        if (target === undefined) {
            throw new Error('packIntoBins requires at least one bin');
        }
        for (let index = 1; index < bins.length; index += 1) {
            const candidate = bins[index];
            if (candidate !== undefined && candidate.estimatedMs < target.estimatedMs) {
                target = candidate;
            }
        }
        target.specs.push(item.spec);
        target.estimatedMs += item.costMs;
    }
    return bins;
}

function binCountForRegular(items: readonly SpecCost[], maxBins: number): number {
    let totalCost = 0;
    for (const item of items) {
        totalCost += item.costMs;
    }
    const desired = Math.max(
        1,
        Math.ceil(totalCost / TARGET_AFFECTED_UNIT_SHARD_MS),
        Math.ceil(items.length / SINGLE_SHARD_MAX_SPECS)
    );
    return Math.min(maxBins, items.length, desired);
}

export function shardNeedsIsolatedAccount(shard: Pick<AffectedUnitShard, 'specs'>): boolean {
    return shard.specs.some(isIsolatedAccountUnitSpec);
}

export function isolatedShardIndices(shards: readonly AffectedUnitShard[]): number[] {
    return shards.filter(shardNeedsIsolatedAccount).map((shard) => shard.index);
}

export function partitionAffectedUnitShards(selectedSpecs: readonly string[]): AffectedUnitShard[] {
    const uniqueSpecs = [...new Set(selectedSpecs)].sort(compareText);
    if (uniqueSpecs.length === 0) {
        return [];
    }
    if (uniqueSpecs.length === 1) {
        const onlySpec = uniqueSpecs[0];
        if (onlySpec === undefined) {
            return [];
        }
        return [{ index: 1, specs: [onlySpec], estimatedMs: estimateAffectedUnitSpecCostMs(onlySpec) }];
    }

    const isolated: SpecCost[] = [];
    const oversized: SpecCost[] = [];
    const regular: SpecCost[] = [];
    for (const spec of uniqueSpecs) {
        const costMs = estimateAffectedUnitSpecCostMs(spec);
        if (isIsolatedAccountUnitSpec(spec)) {
            isolated.push({ spec, costMs });
        } else if (costMs >= DEDICATED_AFFECTED_UNIT_SHARD_MS) {
            oversized.push({ spec, costMs });
        } else {
            regular.push({ spec, costMs });
        }
    }
    oversized.sort(compareSpecCostDesc);
    regular.sort(compareSpecCostDesc);

    const hasIsolated = isolated.length > 0;
    const nonIsolatedMax = MAX_AFFECTED_UNIT_SHARDS - (hasIsolated ? 1 : 0);
    let nonIsolatedBins: MutableBin[] = [];
    if (oversized.length === 0 && regular.length > 0) {
        nonIsolatedBins = packIntoBins(regular, binCountForRegular(regular, nonIsolatedMax));
    } else if (oversized.length >= nonIsolatedMax) {
        nonIsolatedBins = packIntoBins([...oversized, ...regular], nonIsolatedMax);
    } else if (oversized.length > 0) {
        const dedicated: MutableBin[] = oversized.map((item) => ({
            specs: [item.spec],
            estimatedMs: item.costMs,
        }));
        if (regular.length === 0) {
            nonIsolatedBins = dedicated;
        } else {
            const remaining = nonIsolatedMax - oversized.length;
            const regularBins = packIntoBins(regular, binCountForRegular(regular, remaining));
            nonIsolatedBins = [...dedicated, ...regularBins];
        }
    }

    const bins = [...nonIsolatedBins];
    if (hasIsolated) {
        bins.push({
            specs: isolated.map((item) => item.spec),
            estimatedMs: isolated.reduce((sum, item) => sum + item.costMs, 0),
        });
    }

    return bins.map((bin, idx) => {
        if (bin.specs.length === 0) {
            throw new Error(`partitionAffectedUnitShards produced an empty shard at index ${idx + 1}`);
        }
        return {
            index: idx + 1,
            specs: [...bin.specs].sort(compareText),
            estimatedMs: bin.estimatedMs,
        };
    });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSingleShard(
    entry: unknown,
    expectedIndex: number,
    seenSpecs: Set<string>,
    makeError: (code: string, message: string) => Error
): AffectedUnitShard {
    if (!isPlainRecord(entry)) {
        throw makeError('plan-invalid', `shard ${expectedIndex} must be an object`);
    }
    if (entry.index !== expectedIndex) {
        throw makeError('plan-invalid', `shard ${expectedIndex} must have index ${expectedIndex}`);
    }
    if (typeof entry.estimatedMs !== 'number' || !Number.isInteger(entry.estimatedMs) || entry.estimatedMs <= 0) {
        throw makeError('plan-invalid', `shard ${expectedIndex} estimatedMs must be a positive integer`);
    }
    if (!Array.isArray(entry.specs) || entry.specs.length === 0) {
        throw makeError('plan-invalid', `shard ${expectedIndex} specs must be a non-empty array of strings`);
    }
    const specs: string[] = [];
    let previous: string | undefined;
    for (const spec of entry.specs) {
        if (typeof spec !== 'string') {
            throw makeError('plan-invalid', `shard ${expectedIndex} specs must contain only strings`);
        }
        if (previous !== undefined && compareText(previous, spec) >= 0) {
            throw makeError('plan-invalid', `shard ${expectedIndex} specs must be strictly sorted and unique`);
        }
        if (seenSpecs.has(spec)) {
            throw makeError('plan-invalid', `spec ${JSON.stringify(spec)} appears in multiple shards`);
        }
        seenSpecs.add(spec);
        specs.push(spec);
        previous = spec;
    }
    return { index: expectedIndex, specs, estimatedMs: entry.estimatedMs };
}

export function validatePlanShards(
    outcome: string,
    rawShards: unknown,
    selectedSpecs: readonly string[],
    makeError: (code: string, message: string) => Error
): AffectedUnitShard[] {
    if (outcome !== 'affected' && outcome !== 'partial') {
        if (!Array.isArray(rawShards) || rawShards.length > 0) {
            throw makeError('plan-invalid', `outcome ${outcome} requires an empty shards array`);
        }
        return [];
    }
    if (!Array.isArray(rawShards) || rawShards.length === 0 || rawShards.length > MAX_AFFECTED_UNIT_SHARDS) {
        throw makeError('plan-invalid', `outcome ${outcome} requires 1..${MAX_AFFECTED_UNIT_SHARDS} shards`);
    }
    const seenSpecs = new Set<string>();
    const shards = rawShards.map((entry, idx) => validateSingleShard(entry, idx + 1, seenSpecs, makeError));
    if (seenSpecs.size !== selectedSpecs.length || !selectedSpecs.every((spec) => seenSpecs.has(spec))) {
        throw makeError('plan-invalid', 'shards union must equal selectedSpecs exactly');
    }
    return shards;
}

export function resolveShardSelection(
    shards: readonly AffectedUnitShard[],
    envShard: string | undefined,
    makeError: (code: string, message: string) => Error
): ShardSelection {
    if (envShard !== undefined && envShard !== '') {
        if (!/^[1-9]\d*$/u.test(envShard)) {
            throw makeError('plan-shard-invalid', `AFFECTED_UNIT_SHARD ${JSON.stringify(envShard)} is invalid`);
        }
        const shardIndex = Number(envShard);
        const target = shards[shardIndex - 1];
        if (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > shards.length || target === undefined) {
            throw makeError(
                'plan-shard-invalid',
                `AFFECTED_UNIT_SHARD ${shardIndex} is out of range 1..${shards.length}`
            );
        }
        return { shardIndex, shardCount: shards.length, specs: [...target.specs] };
    }
    if (shards.length === 1) {
        const onlyShard = shards[0];
        if (onlyShard === undefined) {
            throw makeError('plan-shard-invalid', 'plan has no shard 1');
        }
        return { shardIndex: 1, shardCount: 1, specs: [...onlyShard.specs] };
    }
    throw makeError('plan-shard-required', `AFFECTED_UNIT_SHARD is required when plan has ${shards.length} shards`);
}
