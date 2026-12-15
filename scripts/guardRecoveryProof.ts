import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { spawnCaptureBytes } from './githubAppIdentity.ts';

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
            if (existsSync(join(ancestor, '.cargo', name)))
                throw new Error('Cargo proof refuses external Cargo configuration');
        }
        const next = dirname(ancestor);
        if (next === ancestor) break;
        ancestor = next;
    }
    for (const name of ['config', 'config.toml']) {
        if (existsSync(join(homedir(), '.cargo', name)))
            throw new Error('Cargo proof refuses Cargo home configuration');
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
            if (line === '') continue;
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
            )
                continue;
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
            )
                continue;
            matches.push(artifact.executable);
        }
        if (matches.length !== 1) throw new Error('Cargo did not produce exactly one matching test artifact');
        const artifactPath = matches[0]!;
        if (!lstatSync(artifactPath).isFile()) throw new Error('Cargo test artifact is not a regular file');
        const executable = realpathSync(artifactPath);
        if (!isInside(realpathSync(targetDir), executable) || !statSync(executable).isFile())
            throw new Error('Cargo test executable is outside the private target directory');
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

/** Resolve only conventional integration targets in the exact committed workspace. */
export async function resolveCommittedCargoTest(
    laneRoot: string,
    head: string,
    target: string
): Promise<ResolvedCargoTest> {
    if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(target)) {
        throw new Error('invalid Cargo recovery head or target');
    }
    const root = realpathSync(laneRoot);
    const git = (args: string[]): Buffer =>
        spawnCaptureBytes('git', args, { cwd: root, maxBufferBytes: CARGO_PROOF_OUTPUT_LIMIT });
    const entries = new Map<string, { mode: string; kind: string }>();
    for (const record of git(['ls-tree', '-r', '-z', '--full-tree', head]).toString('utf8').split('\0')) {
        if (record === '') continue;
        const match = /^(\d{6}) (\w+) [a-f0-9]+\t(.+)$/.exec(record);
        if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined)
            throw new Error('invalid committed tree entry');
        entries.set(match[3], { mode: match[1], kind: match[2] });
    }
    const committedFile = (path: string): string => {
        const entry = entries.get(path);
        if (entry === undefined || entry.kind !== 'blob' || !['100644', '100755'].includes(entry.mode))
            throw new Error('Cargo proof requires a committed regular file');
        const diskPath = join(root, path);
        if (!lstatSync(diskPath).isFile() || realpathSync(diskPath) !== diskPath)
            throw new Error('Cargo proof path is not a regular canonical file');
        const committed = git(['show', `${head}:${path}`]);
        if (!readFileSync(diskPath).equals(committed))
            throw new Error('Cargo proof file differs from the committed tree');
        return committed.toString('utf8');
    };
    const suffix = `/tests/${target}.rs`;
    const sources = [...entries.keys()].filter(
        (path) => /^crates\/[^/]+\/tests\/[^/]+\.rs$/.test(path) && path.endsWith(suffix)
    );
    if (sources.length !== 1 || sources[0] === undefined) throw new Error('Cargo proof target is missing or ambiguous');
    const sourcePath = sources[0];
    const crateDir = sourcePath.slice(0, sourcePath.indexOf('/tests/'));
    if (
        entries.has(`${crateDir}/tests/${target}/main.rs`) ||
        existsSync(join(root, crateDir, 'tests', target, 'main.rs'))
    ) {
        throw new Error('Cargo proof target has a competing directory target');
    }
    committedFile(sourcePath);
    const { parse } = await import('smol-toml');
    const workspace = parse(committedFile('Cargo.toml'));
    const members = (workspace.workspace as { members?: unknown } | undefined)?.members;
    if (!Array.isArray(members) || !members.includes(crateDir))
        throw new Error('Cargo proof crate is not an exact workspace member');
    const manifestRelative = `${crateDir}/Cargo.toml`;
    const manifest = parse(committedFile(manifestRelative));
    const pkg = manifest.package as { name?: unknown; autotests?: unknown } | undefined;
    if (typeof pkg?.name !== 'string' || pkg.name === '' || pkg.autotests === false || manifest.test !== undefined) {
        throw new Error('Cargo proof requires a conventional automatic integration test');
    }
    if (existsSync(join(root, '.cargo/config')) || entries.has('.cargo/config'))
        throw new Error('legacy Cargo configuration is unsupported');
    const configPath = '.cargo/config.toml';
    if (existsSync(join(root, configPath)) || entries.has(configPath)) {
        const config = parse(committedFile(configPath));
        const build = config.build as Record<string, unknown> | undefined;
        if (
            Object.keys(config).some((key) => key !== 'build') ||
            typeof build !== 'object' ||
            build === null ||
            Array.isArray(build) ||
            Object.keys(build).some((key) => key !== 'rustflags') ||
            !Array.isArray(build.rustflags) ||
            build.rustflags.length !== 1 ||
            build.rustflags[0] !== '-Cembed-bitcode=no'
        ) {
            throw new Error('unsupported Cargo proof configuration');
        }
    }
    const packageJson = JSON.parse(committedFile('package.json')) as { scripts?: Record<string, unknown> };
    if (packageJson.scripts?.['cargo:test'] !== 'cargo test') throw new Error('unsupported Cargo test script');
    return { manifestPath: join(root, manifestRelative), packageName: pkg.name, sourcePath: join(root, sourcePath) };
}
