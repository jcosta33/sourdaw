import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { wasmArtifacts } from './wasm-artifacts.ts';

export function buildArguments(
    id: string,
    cargoHome: string,
    workspace: string
): { args: string[]; binary: string; roots: string[] } {
    const spec = wasmArtifacts.packages.find((candidate) => candidate.id === id);
    if (!spec) {
        throw new Error('Unknown WASM package');
    }
    const binaries = spec.schemaSources.filter(
        (path) => path.startsWith(`public/wasm/${id}/`) && path.endsWith('_bg.wasm')
    );
    if (binaries.length !== 1) {
        throw new Error(`Invalid WASM package authority: ${id}`);
    }
    const binary = binaries[0];
    if (!binary) {
        throw new Error(`Invalid WASM package authority: ${id}`);
    }
    const roots: string[] = [];
    const mappings: string[] = [];
    function add(path: string, destination: string): void {
        const aliases = [resolve(path)];
        if (existsSync(path)) {
            aliases.push(realpathSync(path));
        }

        for (const source of aliases) {
            if (source === destination) {
                continue;
            }
            if (!roots.includes(source)) {
                roots.push(source);
            }
            const flag = `--remap-path-prefix=${source}=${destination}`;
            if (!mappings.includes(flag)) {
                mappings.push(flag);
            }
        }
    }
    add(workspace, '/workspace');
    add(cargoHome, '/cargo');
    const registry = join(cargoHome, 'registry', 'src');
    if (existsSync(registry)) {
        add(registry, '/cargo/registry/src');
    }
    const args = ['build', '--target', 'web', '--out-dir', resolve(workspace, 'public/wasm', id)];
    if (!spec.declarations) {
        args.push('--no-typescript');
    }
    args.push('--', '--config', `build.rustflags=${JSON.stringify(mappings)}`);
    return { args, binary: resolve(workspace, binary), roots };
}

export function hasPathLeak(bytes: Buffer, roots: string[]): boolean {
    for (const root of roots) {
        for (const suffix of ['/', '\\', '\0']) {
            if (bytes.includes(Buffer.from(root + suffix))) {
                return true;
            }
        }
        if (bytes.subarray(-Buffer.byteLength(root)).equals(Buffer.from(root))) {
            return true;
        }
    }
    return bytes
        .toString('utf8')
        .split('\0')
        .some((segment) => /(?:\/Users\/|\/home\/|[A-Za-z]:[/\\]Users[/\\])[^/\\]+[/\\]/.test(segment));
}

type BuildIO = {
    spawn: (args: string[], cwd: string) => { status: number | null; error?: Error };
    read: (path: string) => Buffer;
};

export function run(
    id: string,
    io: BuildIO = {
        spawn: (args, cwd) => spawnSync('wasm-pack', args, { cwd, stdio: 'inherit' }),
        read: readFileSync,
    }
): number {
    const override = Object.keys(process.env).some(
        (key) =>
            key === 'RUSTFLAGS' ||
            key === 'CARGO_ENCODED_RUSTFLAGS' ||
            key === 'CARGO_BUILD_RUSTFLAGS' ||
            key === 'CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'
    );
    if (override) {
        throw new Error('WASM build refuses ambient Rust flag overrides');
    }
    const spec = wasmArtifacts.packages.find((candidate) => candidate.id === id);
    if (!spec) {
        throw new Error('Unknown WASM package');
    }
    const cwd = resolve(wasmArtifacts.repoRoot, spec.crateDir);
    const cargoHome = resolve(cwd, process.env.CARGO_HOME || join(homedir(), '.cargo'));
    const { args, binary, roots } = buildArguments(id, cargoHome, wasmArtifacts.repoRoot);
    const result = io.spawn(args, cwd);
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        return result.status ?? 1;
    }
    const outputs = spec.artifacts.filter((path) => path.startsWith(`public/wasm/${id}/`));
    if (!outputs.some((output) => resolve(wasmArtifacts.repoRoot, output) === binary)) {
        throw new Error(`Invalid WASM package authority: ${id}`);
    }
    for (const output of outputs) {
        if (hasPathLeak(io.read(resolve(wasmArtifacts.repoRoot, output)), roots)) {
            throw new Error(`WASM package ${id} contains personal path markers`);
        }
    }
    return 0;
}

if (import.meta.main) {
    process.exitCode = run(process.argv[2] ?? '');
}
