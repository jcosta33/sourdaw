import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { containsPath } from './prContract.ts';
import {
    buildTestFilterSelectionProofCommand,
    parseVitestListJson,
    sameLaneIdentity,
    type LaneIdentity,
    type ListedExecutableTest,
    type ResolvedTestFilterRecovery,
} from './resourceGuardTestFilterRecovery.ts';

import type { GuardFailureReceipt } from './guardFailureReceipt.ts';
import type { GuardedCommandResult } from './resourceGuard.ts';
import type { ResourceProfile } from './resourceGuardBudgets.ts';

export type ExplicitRecoveryProof = {
    port: number;
    origin: string;
};

export function createNodeE2eRecoveryProof(
    receipt: GuardFailureReceipt,
    recoveryCwd: string,
    laneRoot: string
): ExplicitRecoveryProof {
    const canonicalLaneRoot = realpathSync(laneRoot);
    const entrypoint = join(canonicalLaneRoot, 'scripts', 'e2eDevServer.ts');
    if (
        recoveryCwd !== canonicalLaneRoot ||
        realpathSync(entrypoint) !== entrypoint ||
        !statSync(entrypoint).isFile()
    ) {
        throw new Error('recorded node E2E server must use its own lane-root entrypoint and cwd');
    }
    const rawPort = receipt.args[1];
    if (receipt.args.length !== 2 || rawPort === undefined || !/^[0-9]+$/.test(rawPort)) {
        throw new Error('recorded node E2E server requires exactly one explicit decimal port');
    }
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`recorded node E2E server has an invalid port: ${rawPort}`);
    }
    return { port, origin: `http://127.0.0.1:${port}` };
}

export function createExplicitRecoveryProof(
    receipt: GuardFailureReceipt,
    recoveryCwd: string,
    laneRoot: string
): ExplicitRecoveryProof {
    if (receipt.command === 'node' && receipt.args[0] === 'scripts/e2eDevServer.ts') {
        return createNodeE2eRecoveryProof(receipt, recoveryCwd, laneRoot);
    }
    let port = 5173;
    for (let index = 0; index < receipt.args.length; index++) {
        const argument = receipt.args[index];
        if (argument === undefined) {
            continue;
        }
        const inlinePort = argument.startsWith('--port=') ? argument.slice('--port='.length) : undefined;
        const rawPort = argument === '--port' ? receipt.args[index + 1] : inlinePort;
        if (rawPort === undefined) {
            if (argument === '--port') {
                throw new Error('recorded pnpm dev command has a missing port');
            }
            continue;
        }
        port = Number(rawPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`recorded pnpm dev command has an invalid port: ${rawPort}`);
        }
    }
    return { port, origin: `http://127.0.0.1:${port}` };
}

export function canonicalRecoveryDirectory(
    path: string,
    invocationCwd: string,
    laneRoot: string,
    label: string
): string {
    const canonicalLaneRoot = realpathSync(laneRoot);
    let canonicalDirectory: string;
    try {
        canonicalDirectory = realpathSync(resolve(invocationCwd, path));
    } catch {
        throw new Error(`${label} must identify an existing directory`);
    }
    if (!statSync(canonicalDirectory).isDirectory()) {
        throw new Error(`${label} must identify an existing directory`);
    }
    if (!containsPath(canonicalLaneRoot, canonicalDirectory)) {
        throw new Error(`${label} is outside the author lane`);
    }
    return canonicalDirectory;
}

export function resolveRecoveryCwd(input: {
    receipt: GuardFailureReceipt;
    originalCwd?: string;
    invocationCwd: string;
    laneRoot: string;
}): string {
    let attestedCwd: string | undefined;
    if (input.originalCwd !== undefined) {
        attestedCwd = canonicalRecoveryDirectory(
            input.originalCwd,
            input.invocationCwd,
            input.laneRoot,
            '--original-cwd'
        );
    }

    if (input.receipt.cwd === undefined) {
        if (attestedCwd === undefined) {
            throw new Error('legacy guard-failure receipt requires --original-cwd to attest its original directory');
        }
        return attestedCwd;
    }

    const recordedCwd = canonicalRecoveryDirectory(
        input.receipt.cwd,
        input.invocationCwd,
        input.laneRoot,
        'guard-failure receipt cwd'
    );
    if (recordedCwd !== input.receipt.cwd) {
        throw new Error('guard-failure receipt cwd is not canonical');
    }
    if (attestedCwd !== undefined && attestedCwd !== recordedCwd) {
        throw new Error('--original-cwd conflicts with recorded cwd');
    }
    return recordedCwd;
}

type RecoveryCommandInput = {
    command: string;
    args: string[];
    profile: ResourceProfile;
    maxRssBytes: number;
    timeoutMs?: number;
    diskReserveBytes?: number;
    showOutput: boolean;
    cwd: string;
};

export type TestFilterSelectionProofOptions = {
    recovery: ResolvedTestFilterRecovery;
    lane: LaneIdentity;
    proofCwd: string;
    profile: ResourceProfile;
    maxRssBytes: number;
    timeoutMs?: number;
    diskReserveBytes?: number;
    showOutput: boolean;
    detectLaneCwd: string;
    detectLane: (cwd: string) => LaneIdentity | undefined;
    runCommand: (input: RecoveryCommandInput) => Promise<GuardedCommandResult>;
    emitGuardedResult: (label: string, result: GuardedCommandResult, showSuccessOutput?: boolean) => number;
    log: (message: string) => void;
    error: (message: string) => void;
};

export type TestFilterSelectionProofOutcome = { status: 'passed' } | { status: 'refused'; exitCode: number };

function isCleanExit(result: GuardedCommandResult): boolean {
    return result.code === 0 && result.reason === undefined;
}

export async function runTestFilterSelectionProof(
    options: TestFilterSelectionProofOptions
): Promise<TestFilterSelectionProofOutcome> {
    const { recovery, lane } = options;
    options.log(`guard: recovery test-name filter '${recovery.recordedFilter}' -> '${recovery.correctedFilter}'`);
    const proofDirectory = mkdtempSync(join(tmpdir(), 'sourdaw-guard-test-filter-'));
    try {
        const proof = buildTestFilterSelectionProofCommand({
            targets: recovery.targets,
            recordedFilter: recovery.recordedFilter,
            jsonPath: join(proofDirectory, 'selection.json'),
        });
        options.log(
            `guard: checking whether recorded test-name filter '${recovery.recordedFilter}' selects no executable tests at head ${lane.headSha} with '${proof.command} ${proof.args.join(' ')}'`
        );
        const proofResult = await options.runCommand({
            command: proof.command,
            args: proof.args,
            profile: options.profile,
            maxRssBytes: options.maxRssBytes,
            timeoutMs: options.timeoutMs,
            diskReserveBytes: options.diskReserveBytes,
            showOutput: options.showOutput,
            cwd: options.proofCwd,
        });
        if (!isCleanExit(proofResult)) {
            options.emitGuardedResult('pnpm exec vitest list', proofResult, options.showOutput);
            options.error(
                `guard: test-name filter selection proof failed; the guard-failure receipt for lane ${lane.laneName} is preserved and remains unresolved`
            );
            return { status: 'refused', exitCode: 1 };
        }
        let listedExecutableTests: ListedExecutableTest[];
        try {
            listedExecutableTests = parseVitestListJson(readFileSync(join(proofDirectory, 'selection.json'), 'utf8'));
        } catch {
            options.error(
                `guard: test-name filter selection proof did not produce a provable test list; the guard-failure receipt for lane ${lane.laneName} is preserved and remains unresolved`
            );
            return { status: 'refused', exitCode: 1 };
        }
        if (listedExecutableTests.length > 0) {
            options.error(
                `guard: recorded test-name filter '${recovery.recordedFilter}' still selects ${listedExecutableTests.length} executable ${listedExecutableTests.length === 1 ? 'test' : 'tests'} at head ${lane.headSha}; refusing corrected test filter and preserving the guard-failure receipt`
            );
            return { status: 'refused', exitCode: 1 };
        }
        const laneAfterProof = options.detectLane(options.detectLaneCwd);
        if (!sameLaneIdentity(lane, laneAfterProof)) {
            options.error(
                `guard: lane identity or head changed during the test-name filter selection proof; corrected test-filter evidence is not at the current lane head; the guard-failure receipt for lane ${lane.laneName} is preserved and remains unresolved`
            );
            return { status: 'refused', exitCode: 1 };
        }
        options.log(
            `guard: recorded test-name filter '${recovery.recordedFilter}' selected 0 executable tests at head ${lane.headSha}; executing corrected '${recovery.command} ${recovery.args.join(' ')}'`
        );
    } finally {
        rmSync(proofDirectory, { recursive: true, force: true });
    }
    return { status: 'passed' };
}
