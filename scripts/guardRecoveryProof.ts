import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    existsSync,
    lstatSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { spawnCapture, spawnCaptureBytes } from './githubAppIdentity.ts';
import {
    cargoTestInvocationDigest,
    clearGuardFailureReceiptIfUnchanged,
    guardFailureReceiptPath,
    readReceiptSnapshot,
    sameReceiptSnapshot,
    type ClearGuardFailureReceiptPorts,
    type GuardOriginalEvidence,
    type GuardReceiptSnapshot,
} from './guardFailureReceipt.ts';
import type {
    DetectedLane,
    ResourceProfile,
    runGuardedCommand,
    resolveDefaultMaxRssBytes,
    emitGuardedResult,
} from './resourceGuard.ts';
import { tomlTableLines } from './workspaceManifestFingerprint.ts';

function comparableRoot(root: string): string {
    try {
        return realpathSync(root);
    } catch {
        return resolve(root);
    }
}

export function sameCheckoutRoot(left: string, right: string): boolean {
    return comparableRoot(left) === comparableRoot(right);
}

export type CargoTestProofInput = {
    laneRoot: string;
    manifestPath: string;
    packageName: string;
    target: string;
    sourcePath: string;
    caseName: string;
    tempRoot: string;
};

const CARGO_PROOF_OUTPUT_LIMIT = 8 * 1024 * 1024;

function isInside(root: string, path: string): boolean {
    const child = relative(root, path);
    return (
        child !== '' &&
        !child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
        child !== '..' &&
        !isAbsolute(child)
    );
}

function runProofChild(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: CARGO_PROOF_OUTPUT_LIMIT });
    if (result.error !== undefined || result.status !== 0 || result.signal !== null) {
        throw new Error('Cargo test proof child failed or exceeded its output limit');
    }
    return result.stdout;
}

function assertCargoProofEnvironment(lane: string): void {
    for (const key of Object.keys(process.env)) {
        if (key !== 'CARGO_BUILD_JOBS' && /^(?:RUSTC.*|RUSTUP_.*|RUSTFLAGS|CARGO_.*)$/.test(key)) {
            throw new Error('Cargo proof refuses compiler or target environment overrides');
        }
    }
    let ancestor = dirname(lane);
    while (true) {
        for (const name of ['config', 'config.toml']) {
            if (existsSync(join(ancestor, '.cargo', name))) {
                throw new Error('Cargo proof refuses external Cargo configuration');
            }
        }
        const next = dirname(ancestor);
        if (next === ancestor) {
            break;
        }
        ancestor = next;
    }
    for (const name of ['config', 'config.toml']) {
        if (existsSync(join(homedir(), '.cargo', name))) {
            throw new Error('Cargo proof refuses Cargo home configuration');
        }
    }
}

/** Called only inside an admitted guard process after manifest, environment and receipt validation. */
export function proveCargoIntegrationTest(input: CargoTestProofInput): void {
    const lane = realpathSync(input.laneRoot);
    assertCargoProofEnvironment(lane);
    const manifest = realpathSync(input.manifestPath);
    const source = realpathSync(input.sourcePath);
    if (
        !isInside(lane, manifest) ||
        !isInside(lane, source) ||
        !statSync(manifest).isFile() ||
        !statSync(source).isFile()
    ) {
        throw new Error('Cargo proof paths are not regular files in the lane');
    }
    const targetDir = mkdtempSync(join(realpathSync(input.tempRoot), 'cargo-proof-'));
    {
        const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
        const output = runProofChild(
            'cargo',
            [
                'test',
                '--no-run',
                '--message-format=json',
                '--locked',
                '--offline',
                '--manifest-path',
                manifest,
                '--package',
                input.packageName,
                '--test',
                input.target,
            ],
            lane,
            env
        );
        const matches: string[] = [];
        for (const line of output.split('\n')) {
            if (line === '') {
                continue;
            }
            let event: unknown;
            try {
                event = JSON.parse(line);
            } catch {
                throw new Error('Cargo emitted invalid JSON');
            }
            if (
                typeof event !== 'object' ||
                event === null ||
                !('reason' in event) ||
                event.reason !== 'compiler-artifact'
            ) {
                continue;
            }
            const artifact = event as {
                manifest_path?: unknown;
                target?: { name?: unknown; kind?: unknown; src_path?: unknown };
                profile?: { test?: unknown };
                executable?: unknown;
            };
            if (
                artifact.manifest_path !== manifest ||
                artifact.target?.name !== input.target ||
                !Array.isArray(artifact.target.kind) ||
                artifact.target.kind.length !== 1 ||
                artifact.target.kind[0] !== 'test' ||
                artifact.target.src_path !== source ||
                artifact.profile?.test !== true ||
                typeof artifact.executable !== 'string'
            ) {
                continue;
            }
            matches.push(artifact.executable);
        }
        if (matches.length !== 1) {
            throw new Error('Cargo did not produce exactly one matching test artifact');
        }
        const artifactPath = matches[0];
        if (artifactPath === undefined) {
            throw new Error('Cargo test artifact is missing');
        }
        if (!lstatSync(artifactPath).isFile()) {
            throw new Error('Cargo test artifact is not a regular file');
        }
        const executable = realpathSync(artifactPath);
        if (!isInside(realpathSync(targetDir), executable) || !statSync(executable).isFile()) {
            throw new Error('Cargo test executable is outside the private target directory');
        }
        const result = spawnSync(executable, ['--exact', '--format', 'pretty', input.caseName], {
            cwd: dirname(manifest),
            env,
            encoding: 'utf8',
            maxBuffer: CARGO_PROOF_OUTPUT_LIMIT,
        });
        if (result.error !== undefined || result.status !== 0 || result.signal !== null || result.stderr !== '') {
            throw new Error('Cargo test executable failed or produced unexpected stderr');
        }
        const expected = `\nrunning 1 test\ntest ${input.caseName} ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; `;
        if (
            !result.stdout.startsWith(expected) ||
            !/^\d+ filtered out; finished in \d+\.\d+s\n\n$/.test(result.stdout.slice(expected.length))
        ) {
            throw new Error('Cargo test output did not prove the exact successful case');
        }
    }
}

export type ResolvedCargoTest = {
    manifestPath: string;
    packageName: string;
    sourcePath: string;
};

function assertCargoWorkspaceMember(workspaceText: string, crateDir: string): void {
    const workspaceLines = [...tomlTableLines(workspaceText)];
    const rootLines = workspaceLines.filter(({ header }) => header === '');
    const memberLines = workspaceLines.filter(
        ({ header, line }) => header === 'workspace' && /^members\s*=/.test(line)
    );
    if (rootLines.length !== 0 || memberLines.length !== 1 || memberLines[0] === undefined) {
        throw new Error('Cargo proof requires literal workspace members');
    }
    const memberList =
        /^members\s*=\s*\[\s*((?:"crates\/[a-zA-Z0-9_-]+"\s*(?:,\s*"crates\/[a-zA-Z0-9_-]+"\s*)*,?)?)\]$/.exec(
            memberLines[0].line
        );
    if (
        memberList?.[1] === undefined ||
        ![...memberList[1].matchAll(/"(crates\/[a-zA-Z0-9_-]+)"/g)].some((item) => item[1] === crateDir)
    ) {
        throw new Error('Cargo proof crate is not an exact workspace member');
    }
}

function cargoPackageName(manifestText: string): string {
    for (const raw of manifestText.split('\n')) {
        const line = raw.trim();
        if (
            (line.startsWith('[[') && !/^\[\[bench\]\]\s*(?:#.*)?$/.test(line)) ||
            /^\[\s*["']?test(?:["'.\]\s])/.test(line) ||
            /^\[\s*["']package["']/.test(line)
        ) {
            throw new Error('Cargo proof refuses explicit or ambiguous test tables');
        }
    }
    const manifestLines = [...tomlTableLines(manifestText)];
    if (manifestLines.some(({ header }) => header === '')) {
        throw new Error('Cargo proof refuses dotted or top-level package declarations');
    }
    const packageLines = manifestLines.filter(({ header }) => header === 'package');
    if (packageLines.some(({ line }) => !/^[a-zA-Z0-9_-]+(?:\.workspace)?\s*=/.test(line))) {
        throw new Error('Cargo proof refuses ambiguous package keys');
    }
    const names = packageLines
        .map(({ line }) => /^name\s*=\s*"([a-zA-Z0-9][a-zA-Z0-9_-]*)"$/.exec(line))
        .filter((match) => match !== null);
    const auto = packageLines.filter(({ line }) => /^autotests\s*=/.test(line));
    if (
        names.length !== 1 ||
        names[0]?.[1] === undefined ||
        auto.some(({ line }) => !/^autotests\s*=\s*true$/.test(line))
    ) {
        throw new Error('Cargo proof requires a conventional automatic integration test');
    }
    return names[0][1];
}

function assertCargoLaneConfig(
    root: string,
    entries: Map<string, { mode: string; kind: string }>,
    committedFile: (path: string) => string
): void {
    if (existsSync(join(root, '.cargo/config')) || entries.has('.cargo/config')) {
        throw new Error('legacy Cargo configuration is unsupported');
    }
    const configPath = '.cargo/config.toml';
    if (existsSync(join(root, configPath)) || entries.has(configPath)) {
        const configText = committedFile(configPath);
        const headers = configText
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith('['));
        const config = [...tomlTableLines(configText)];
        if (
            headers.length !== 1 ||
            !/^\[build\]\s*(?:#.*)?$/.test(headers[0] ?? '') ||
            config.length !== 1 ||
            config[0]?.header !== 'build' ||
            !/^rustflags\s*=\s*\[\s*"-Cembed-bitcode=no"\s*,?\s*\]$/.test(config[0].line)
        ) {
            throw new Error('unsupported Cargo proof configuration');
        }
    }
}

/** Resolve only conventional integration targets in the exact committed workspace. */
export function resolveCommittedCargoTest(laneRoot: string, head: string, target: string): ResolvedCargoTest {
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(target)) {
        throw new Error('invalid Cargo recovery head or target');
    }
    const root = realpathSync(laneRoot);
    const git = (args: string[]): Buffer =>
        spawnCaptureBytes('git', args, { cwd: root, maxBufferBytes: CARGO_PROOF_OUTPUT_LIMIT });
    const entries = new Map<string, { mode: string; kind: string }>();
    for (const record of git(['ls-tree', '-r', '-z', '--full-tree', head]).toString('utf8').split('\0')) {
        if (record === '') {
            continue;
        }
        const match = /^(\d{6}) (\w+) [a-f0-9]+\t(.+)$/.exec(record);
        if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
            throw new Error('invalid committed tree entry');
        }
        entries.set(match[3], { mode: match[1], kind: match[2] });
    }
    const committedFile = (path: string): string => {
        const entry = entries.get(path);
        if (entry === undefined || entry.kind !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
            throw new Error('Cargo proof requires a committed regular file');
        }
        const diskPath = join(root, path);
        if (!lstatSync(diskPath).isFile() || realpathSync(diskPath) !== diskPath) {
            throw new Error('Cargo proof path is not a regular canonical file');
        }
        const committed = git(['show', `${head}:${path}`]);
        if (!readFileSync(diskPath).equals(committed)) {
            throw new Error('Cargo proof file differs from the committed tree');
        }
        return committed.toString('utf8');
    };
    const suffix = `/tests/${target}.rs`;
    const sources = [...entries.keys()].filter(
        (path) => /^crates\/[^/]+\/tests\/[^/]+\.rs$/.test(path) && path.endsWith(suffix)
    );
    if (sources.length !== 1 || sources[0] === undefined) {
        throw new Error('Cargo proof target is missing or ambiguous');
    }
    const sourcePath = sources[0];
    const crateDir = sourcePath.slice(0, sourcePath.indexOf('/tests/'));
    if (
        entries.has(`${crateDir}/tests/${target}/main.rs`) ||
        existsSync(join(root, crateDir, 'tests', target, 'main.rs'))
    ) {
        throw new Error('Cargo proof target has a competing directory target');
    }
    committedFile(sourcePath);
    assertCargoWorkspaceMember(committedFile('Cargo.toml'), crateDir);
    const manifestRelative = `${crateDir}/Cargo.toml`;
    const packageName = cargoPackageName(committedFile(manifestRelative));
    assertCargoLaneConfig(root, entries, committedFile);
    const packageJson = JSON.parse(committedFile('package.json')) as { scripts?: Record<string, unknown> };
    if (packageJson.scripts?.['cargo:test'] !== 'cargo test') {
        throw new Error('unsupported Cargo test script');
    }
    return { manifestPath: join(root, manifestRelative), packageName, sourcePath: join(root, sourcePath) };
}

type CargoProofRun = NonNullable<GuardOriginalEvidence['run']>;
type CargoProofClaim = { path: string; bytes: Buffer; dev: number; ino: number; run: CargoProofRun };

function cargoProofClaimPath(lane: DetectedLane, digest: string): string {
    return `${guardFailureReceiptPath(lane.primaryRoot, lane.laneName)}.cargo-proof-${digest}`;
}

function hasCargoProofOrphan(path: string): boolean {
    return readdirSync(dirname(path)).some((name) => name.startsWith(`${basename(path)}.release-`));
}

function claimCargoProofAttempt(
    lane: DetectedLane,
    snapshot: GuardReceiptSnapshot,
    digest: string,
    run: CargoProofRun
): CargoProofClaim {
    const path = cargoProofClaimPath(lane, digest);
    const bytes = Buffer.from(`${JSON.stringify({ version: 1, digest, dev: snapshot.dev, ino: snapshot.ino, run })}\n`);
    try {
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        throw new Error('Cargo recovery has an existing or unclaimable attempt; receipt remains stopped', {
            cause: error,
        });
    }
    if (hasCargoProofOrphan(path)) {
        throw new Error('Cargo recovery found a concurrent orphan; attempt remains held');
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error('Cargo recovery attempt claim is ambiguous');
    }
    return { path, bytes, dev: stat.dev, ino: stat.ino, run };
}

function releaseCargoProofAttempt(claim: CargoProofClaim): void {
    const claimedPath = `${claim.path}.release-${randomUUID()}`;
    renameSync(claim.path, claimedPath);
    const stat = lstatSync(claimedPath);
    if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== claim.dev ||
        stat.ino !== claim.ino ||
        !readFileSync(claimedPath).equals(claim.bytes)
    ) {
        throw new Error('Cargo recovery attempt claim changed; preserving its orphan');
    }
    rmSync(claimedPath);
}

export function readBoundCargoRecoverySnapshot(lane: DetectedLane, cwd: string, digest: string): GuardReceiptSnapshot {
    const root = realpathSync(lane.worktreePath);
    if (realpathSync(cwd) !== root) {
        throw new Error('Cargo recovery must run at the author lane root');
    }
    const snapshot = readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName), true);
    if (snapshot === undefined) {
        throw new Error('Cargo recovery requires an active canonical receipt');
    }
    const receipt = snapshot.receipt;
    if (
        createHash('sha256').update(snapshot.bytes).digest('hex') !== digest ||
        receipt.originalInvocationDigest === undefined ||
        receipt.originalInvocationDigest !== cargoTestInvocationDigest(receipt) ||
        receipt.lane !== lane.laneName ||
        receipt.branch !== lane.branch ||
        receipt.headSha !== lane.headSha ||
        receipt.cwd !== root
    ) {
        throw new Error('Cargo recovery receipt or lane identity does not match');
    }
    if (
        spawnCapture('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], {
            cwd: root,
            trim: false,
        }) !== ''
    ) {
        throw new Error('Cargo recovery requires a clean author lane');
    }
    return snapshot;
}

type CargoRecoveryPorts = {
    digest: string;
    cwd: string;
    detectLane: (cwd: string) => DetectedLane | undefined;
    assertModulesPreflight: (cwd: string) => void;
    runCommand: typeof runGuardedCommand;
    profile: ResourceProfile;
    explicitProfile: boolean;
    maxRssBytes?: number;
    diskReserveBytes?: number;
    showOutput: boolean;
    clearReceiptPorts?: ClearGuardFailureReceiptPorts;
    guardSourcePath: string;
    resolveDefaultMaxRssBytes: typeof resolveDefaultMaxRssBytes;
    emitGuardedResult: typeof emitGuardedResult;
    log: (message: string) => void;
};
async function runCargoRecoveryProof(
    ports: CargoRecoveryPorts,
    lane: DetectedLane,
    snapshot: GuardReceiptSnapshot,
    resolved: ResolvedCargoTest,
    target: string,
    caseName: string,
    recheck: () => void
): Promise<void> {
    const receipt = snapshot.receipt;
    const digest = ports.digest;
    const attempt: { claim?: CargoProofClaim } = {};
    let cleanupProved = false;
    try {
        const result = await ports.runCommand({
            command: process.execPath,
            args: [
                ports.guardSourcePath,
                '--internal-cargo-proof',
                JSON.stringify({
                    laneRoot: lane.worktreePath,
                    ...resolved,
                    target,
                    caseName,
                }),
            ],
            profile: ports.explicitProfile ? ports.profile : (receipt.profile as ResourceProfile),
            maxRssBytes:
                ports.maxRssBytes ??
                ports.resolveDefaultMaxRssBytes({ profile: ports.profile, command: 'pnpm', args: ['cargo:test'] }),
            diskReserveBytes: ports.diskReserveBytes,
            showOutput: ports.showOutput,
            cwd: lane.worktreePath,
            requireOwnedSession: true,
            beforeSpawn: (run) => {
                recheck();
                attempt.claim = claimCargoProofAttempt(lane, snapshot, digest, run);
            },
            onPreSpawnDisposed: (run) => {
                if (attempt.claim !== undefined && JSON.stringify(attempt.claim.run) === JSON.stringify(run)) {
                    releaseCargoProofAttempt(attempt.claim);
                    delete attempt.claim;
                }
            },
        });
        cleanupProved =
            attempt.claim !== undefined &&
            result.cleanupUnproved !== true &&
            result.retainedStorage === undefined &&
            result.cleanupEvidence?.phase === 'running' &&
            result.cleanupEvidence.run !== null &&
            result.cleanupEvidence.run.token !== receipt.original?.run?.token &&
            JSON.stringify(result.cleanupEvidence.run) === JSON.stringify(attempt.claim.run) &&
            result.cleanupEvidence.process === 'exited' &&
            result.cleanupEvidence.storage === 'removed';
        if (!(result.code === 0 && result.reason === undefined) || result.signal !== null || !cleanupProved) {
            if (!(result.code === 0 && result.reason === undefined) || result.signal !== null) {
                ports.emitGuardedResult(process.execPath, result, ports.showOutput);
            }
            throw new Error('Cargo recovery proof or cleanup failed; receipt remains stopped');
        }
        recheck();
        const cleared = clearGuardFailureReceiptIfUnchanged(lane.primaryRoot, lane.laneName, receipt, {
            ...ports.clearReceiptPorts,
            snapshot,
        });
        if (
            cleared.status !== 'cleared' ||
            readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName), true) !== undefined
        ) {
            throw new Error('Cargo recovery receipt changed or could not be cleared');
        }
    } finally {
        if (cleanupProved && attempt.claim !== undefined) {
            releaseCargoProofAttempt(attempt.claim);
        }
    }
}

export async function executeCargoRecovery(ports: CargoRecoveryPorts): Promise<number> {
    const lane = ports.detectLane(ports.cwd);
    if (lane === undefined) {
        throw new Error('Cargo recovery requires an author lane');
    }
    const digest = ports.digest;
    const snapshot = readBoundCargoRecoverySnapshot(lane, ports.cwd, digest);
    const receipt = snapshot.receipt;
    const target = receipt.args[3];
    const caseName = receipt.args[4];
    if (target === undefined || caseName === undefined) {
        throw new Error('invalid Cargo recovery invocation');
    }
    const resolved = resolveCommittedCargoTest(lane.worktreePath, lane.headSha, target);
    ports.assertModulesPreflight(lane.worktreePath);
    const recheck = () => {
        const currentLane = ports.detectLane(ports.cwd);
        if (currentLane === undefined) {
            throw new Error('Cargo recovery lane disappeared');
        }
        const current = readBoundCargoRecoverySnapshot(currentLane, ports.cwd, digest);
        if (!sameReceiptSnapshot(snapshot, current)) {
            throw new Error('Cargo recovery receipt was replaced');
        }
    };
    const claimPath = cargoProofClaimPath(lane, digest);
    if (existsSync(claimPath) || hasCargoProofOrphan(claimPath)) {
        throw new Error('Cargo recovery has an existing attempt or orphan; receipt remains stopped');
    }
    await runCargoRecoveryProof(ports, lane, snapshot, resolved, target, caseName, recheck);
    ports.log(
        `guard: Cargo recovery succeeded for package ${resolved.packageName}, target ${target}, case ${caseName}; guard-failure receipt cleared for lane ${lane.laneName}`
    );
    return 0;
}
