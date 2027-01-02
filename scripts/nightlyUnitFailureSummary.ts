import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    MAX_UNIT_FAILURE_ARTIFACT_BYTES,
    mergeUnitFailureShards,
    NIGHTLY_UNIT_FAILURES_FILE,
    parseUnitFailureShardPacket,
    type NightlyUnitFailureSummary,
    type UnitFailureShardPacket,
} from './nightlyUnitFailures.ts';

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const SHARD_FILE_PATTERN = /^shard-\d+\.json$/;
const MAX_SHARDS = 32;

function parsePositiveInt(raw: string | undefined, name: string, max = Number.MAX_SAFE_INTEGER): number {
    if (raw === undefined || !POSITIVE_INT_PATTERN.test(raw)) {
        throw new Error(`${name} must be a positive integer`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) {
        throw new Error(`${name} is outside allowed bounds`);
    }
    return value;
}

function readShardPackets(shardsDir: string): UnitFailureShardPacket[] {
    if (!existsSync(shardsDir)) {
        return [];
    }
    const packets: UnitFailureShardPacket[] = [];
    const entries = readdirSync(shardsDir, { withFileTypes: true }).sort((left, right) => {
        if (left.name < right.name) {
            return -1;
        }
        if (left.name > right.name) {
            return 1;
        }
        return 0;
    });
    for (const entry of entries) {
        if (!entry.isFile() || !SHARD_FILE_PATTERN.test(entry.name)) {
            continue;
        }
        const filePath = join(shardsDir, entry.name);
        try {
            const stats = statSync(filePath);
            if (!stats.isFile() || stats.size > MAX_UNIT_FAILURE_ARTIFACT_BYTES) {
                continue;
            }
            const packet = parseUnitFailureShardPacket(readFileSync(filePath, 'utf8'));
            if (packet !== undefined) {
                packets.push(packet);
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            console.error(`Could not read shard failure packet ${entry.name}: ${detail}`);
        }
    }
    return packets;
}

function isSafeIntRange(value: number, min: number, max: number): boolean {
    return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function buildNightlyUnitFailureSummaryFromDir(params: {
    shardsDir: string;
    summaryDir: string;
    runId: number;
    attempt: number;
    headSha: string;
    expectedShards: number;
}): NightlyUnitFailureSummary {
    if (
        !isSafeIntRange(params.runId, 1, Number.MAX_SAFE_INTEGER) ||
        !isSafeIntRange(params.attempt, 1, Number.MAX_SAFE_INTEGER) ||
        !SHA40_PATTERN.test(params.headSha) ||
        !isSafeIntRange(params.expectedShards, 1, MAX_SHARDS)
    ) {
        throw new Error('Invalid summary parameters');
    }
    const summary = mergeUnitFailureShards({
        runId: params.runId,
        attempt: params.attempt,
        headSha: params.headSha,
        expectedShards: params.expectedShards,
        packets: readShardPackets(params.shardsDir),
    });
    mkdirSync(params.summaryDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(params.summaryDir, NIGHTLY_UNIT_FAILURES_FILE), JSON.stringify(summary), { mode: 0o600 });
    return summary;
}

function main(env: NodeJS.ProcessEnv = process.env): number {
    const shardsDir = env.UNIT_FAILURE_SHARDS_DIR;
    const summaryDir = env.UNIT_FAILURE_SUMMARY_DIR;
    const headSha = env.GITHUB_SHA;
    if (!shardsDir || !summaryDir || !headSha || !SHA40_PATTERN.test(headSha)) {
        throw new Error('UNIT_FAILURE_SHARDS_DIR, UNIT_FAILURE_SUMMARY_DIR, and 40-char GITHUB_SHA are required');
    }
    const summary = buildNightlyUnitFailureSummaryFromDir({
        shardsDir,
        summaryDir,
        runId: parsePositiveInt(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID'),
        attempt: parsePositiveInt(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT'),
        headSha,
        expectedShards: env.EXPECTED_SHARDS ? parsePositiveInt(env.EXPECTED_SHARDS, 'EXPECTED_SHARDS', MAX_SHARDS) : 8,
    });
    console.info(
        `Built unit failure summary: complete=${summary.complete} shards=${summary.completedShards.length}/${summary.expectedShards} failures=${summary.failures.length}`
    );
    return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
