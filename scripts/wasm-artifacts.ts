#!/usr/bin/env node
/**
 * Shared fingerprint toolkit for the generated Rust→WASM artifacts.
 *
 * The wasm-bindgen "bindgen format" (schema) is unstable: the generated `.js`
 * glue and the paired `_bg.wasm` binary carry a matching 16-hex schema id and
 * MUST be regenerated together. A hand-committed pair produced from a different
 * crate revision or a different toolchain drifts silently — the class that fired
 * as #657 and left the mismatched `daw_dsp_bg.wasm` twin behind.
 *
 * This module is the single source of truth for:
 *  - which packages / crates / artifacts are fingerprinted,
 *  - the pinned generation toolchain (wasm-pack / wasm-bindgen / rust / wasm-opt),
 *  - hashing crate source closures at a Git revision,
 *  - extracting the embedded wasm-bindgen schema id,
 *  - reading and validating the committed manifest.
 *
 * `gen-wasm-manifest.ts` writes the manifest during `pnpm wasm:all`;
 * `verify-wasm-artifacts.ts` (`pnpm wasm:verify`) reads it back and checks the
 * committed artifacts' schema pairing, digest integrity, toolchain pins and
 * metadata. Freshness of artifacts against their crate sources is proven by the
 * required PR validation job that rebuilds affected packages and compares the
 * generated output with the committed files.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { wasmToolchainPins } from './wasmToolchainPins.ts';
import { workspaceDependencyNames, workspaceManifestFingerprintInput } from './workspaceManifestFingerprint.ts';

/** Absolute path to the repository root (this file lives in `<root>/scripts`). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Committed manifest that pairs each package's artifacts ⇄ schema ⇄ toolchain pins. */
const manifestPath = join(repoRoot, 'public/wasm/manifest.json');

export type WasmToolchain = {
    wasmPack: string;
    wasmBindgen: string;
    rustToolchain: string;
    wasmOpt: string;
};

/** The generated TypeScript declaration files of a package. */
export type WasmDeclarationFiles = {
    /** The public served API-surface declaration (wasm-pack output). */
    public: string;
    /** The public raw-export declaration paired with `_bg.wasm` (wasm-pack output). */
    publicBg: string;
    /** The worklet-tree mirror, copied from `public` by the gen script. */
    src: string;
};

export type WasmPackageSpec = {
    /** Package directory name under `public/wasm/`. */
    id: string;
    /** Crate directory, relative to the repo root. */
    crateDir: string;
    /**
     * The `package.json` script that rebuilds this package. It is not derivable
     * from `id` (`daw-dsp` builds via `wasm:dsp`, `daw-wasm-decoder` via
     * `wasm:decoder`), and every drift message tells the reader to run it — a
     * guessed name sends them to a script that does not exist.
     */
    buildScript: string;
    /**
     * Files that embed a wasm-bindgen schema id and must all agree. The glue
     * `.js` and the `_bg.wasm` binary of a coherent build share one id; a
     * mismatch is the #657 drift signature.
     */
    schemaSources: string[];
    /** Committed files fingerprinted for byte integrity, relative to the root. */
    artifacts: string[];
    /**
     * Generated `.d.ts` files mirrored into the worklet tree, or `undefined`
     * for packages with no declarations (`daw-wasm-decoder`).
     */
    declarations?: WasmDeclarationFiles;
};

export type WasmPackageManifest = {
    crate: string;
    schemaHash: string;
    artifacts: Record<string, string>;
};

export type WasmManifest = {
    comment: string;
    toolchain: WasmToolchain;
    packages: Record<string, WasmPackageManifest>;
};

/**
 * The four wasm packages built by `pnpm wasm:all`. `daw-wasm-decoder` has no
 * worklet glue (built `--no-typescript`, no gen script), so it fingerprints only
 * its served pair.
 */
const wasmPackages: readonly WasmPackageSpec[] = [
    {
        id: 'daw-dsp',
        crateDir: 'crates/daw-dsp',
        buildScript: 'wasm:dsp',
        schemaSources: [
            'public/wasm/daw-dsp/daw_dsp.js',
            'public/wasm/daw-dsp/daw_dsp_bg.wasm',
            'src/modules/AudioEngine/wasm/daw_dsp.js',
        ],
        artifacts: [
            'public/wasm/daw-dsp/daw_dsp.js',
            'public/wasm/daw-dsp/daw_dsp_bg.wasm',
            'public/wasm/daw-dsp/daw_dsp.d.ts',
            'public/wasm/daw-dsp/daw_dsp_bg.wasm.d.ts',
            'public/wasm/daw-dsp/package.json',
            'src/modules/AudioEngine/wasm/daw_dsp.js',
            'src/modules/AudioEngine/wasm/daw_dsp.d.ts',
        ],
        declarations: {
            public: 'public/wasm/daw-dsp/daw_dsp.d.ts',
            publicBg: 'public/wasm/daw-dsp/daw_dsp_bg.wasm.d.ts',
            src: 'src/modules/AudioEngine/wasm/daw_dsp.d.ts',
        },
    },
    {
        id: 'proof-chamber',
        crateDir: 'crates/proof-chamber',
        buildScript: 'wasm:proof-chamber',
        schemaSources: [
            'public/wasm/proof-chamber/proof_chamber.js',
            'public/wasm/proof-chamber/proof_chamber_bg.wasm',
            'src/modules/AudioEngine/wasm/proof_chamber.js',
        ],
        artifacts: [
            'public/wasm/proof-chamber/proof_chamber.js',
            'public/wasm/proof-chamber/proof_chamber_bg.wasm',
            'public/wasm/proof-chamber/proof_chamber.d.ts',
            'public/wasm/proof-chamber/proof_chamber_bg.wasm.d.ts',
            'public/wasm/proof-chamber/package.json',
            'src/modules/AudioEngine/wasm/proof_chamber.js',
            'src/modules/AudioEngine/wasm/proof_chamber.d.ts',
        ],
        declarations: {
            public: 'public/wasm/proof-chamber/proof_chamber.d.ts',
            publicBg: 'public/wasm/proof-chamber/proof_chamber_bg.wasm.d.ts',
            src: 'src/modules/AudioEngine/wasm/proof_chamber.d.ts',
        },
    },
    {
        id: 'scoring',
        crateDir: 'crates/scoring',
        buildScript: 'wasm:scoring',
        schemaSources: [
            'public/wasm/scoring/scoring.js',
            'public/wasm/scoring/scoring_bg.wasm',
            'src/modules/AudioEngine/wasm/scoring.js',
        ],
        artifacts: [
            'public/wasm/scoring/scoring.js',
            'public/wasm/scoring/scoring_bg.wasm',
            'public/wasm/scoring/scoring.d.ts',
            'public/wasm/scoring/scoring_bg.wasm.d.ts',
            'public/wasm/scoring/package.json',
            'src/modules/AudioEngine/wasm/scoring.js',
            'src/modules/AudioEngine/wasm/scoring.d.ts',
        ],
        declarations: {
            public: 'public/wasm/scoring/scoring.d.ts',
            publicBg: 'public/wasm/scoring/scoring_bg.wasm.d.ts',
            src: 'src/modules/AudioEngine/wasm/scoring.d.ts',
        },
    },
    {
        id: 'daw-wasm-decoder',
        crateDir: 'crates/daw-wasm-decoder',
        buildScript: 'wasm:decoder',
        schemaSources: [
            'public/wasm/daw-wasm-decoder/daw_wasm_decoder.js',
            'public/wasm/daw-wasm-decoder/daw_wasm_decoder_bg.wasm',
        ],
        artifacts: [
            'public/wasm/daw-wasm-decoder/daw_wasm_decoder.js',
            'public/wasm/daw-wasm-decoder/daw_wasm_decoder_bg.wasm',
            'public/wasm/daw-wasm-decoder/package.json',
        ],
    },
];

/** The wasm-bindgen schema id is stamped next to `__wbindgen_throw_`. */
const schemaMarker = /__wbindgen_throw_([0-9a-f]{16})/;

function sha256(bytes: Buffer): string {
    return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function absolute(relPath: string): string {
    return join(repoRoot, relPath);
}

function hashFile(relPath: string): string {
    return sha256(readFileSync(absolute(relPath)));
}

function collectRustSources(dirAbs: string, acc: string[]): void {
    for (const entry of readdirSync(dirAbs)) {
        const entryAbs = join(dirAbs, entry);
        if (statSync(entryAbs).isDirectory()) {
            collectRustSources(entryAbs, acc);
            continue;
        }
        if (entry.endsWith('.rs')) {
            acc.push(entryAbs);
        }
    }
}

/**
 * The first capture group of a match that has already succeeded.
 *
 * Every pattern in this file declares exactly one group, so a match always
 * carries it — but the index signature is optional, and the alternative at
 * seven call sites is a non-null assertion that would hide a pattern edited to
 * drop its group. `subject` names what was being read so that mistake fails
 * loudly instead of producing `undefined` downstream.
 */
function firstCapture(match: RegExpMatchArray, subject: string): string {
    const captured = match[1];
    if (captured === undefined) {
        throw new Error(`Pattern for ${subject} matched without its capture group`);
    }
    return captured;
}

/** Matches a Cargo `path = "..."` dependency (any dependency section). */
const pathDepPattern = /path\s*=\s*"([^"]+)"/g;

/**
 * The files and directories that determine one compiled cdylib, abstracted over
 * the working tree (for generator triggers) and a Git revision (for PR
 * selection). `read` and `exists` take repository-relative POSIX paths.
 */
type WasmClosureTree = {
    read(relPath: string): Buffer;
    /** A content identity for hashing; need not be a cryptographic digest of the bytes. */
    identity(relPath: string): string;
    exists(relPath: string): boolean;
    rustSources(relDir: string): string[];
};

function workingTreeClosureTree(): WasmClosureTree {
    return {
        read(relPath) {
            return readFileSync(absolute(relPath));
        },
        identity(relPath) {
            return createHash('sha256')
                .update(readFileSync(absolute(relPath)))
                .digest('hex');
        },
        exists(relPath) {
            return existsSync(absolute(relPath));
        },
        rustSources(relDir) {
            const found: string[] = [];
            collectRustSources(absolute(relDir), found);
            return found.map((path) => relative(repoRoot, path).replaceAll('\\', '/'));
        },
    };
}

function gitOutput(root: string, args: string[]): Buffer {
    return execFileSync('git', ['-C', root, ...args], {
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
    });
}

/** A cached read view of one Git revision, rooted at `root`. */
function gitClosureTree(root: string, revision: string): WasmClosureTree {
    let entries: Map<string, string> | undefined;
    const objects = (): Map<string, string> => {
        if (entries === undefined) {
            entries = new Map();
            for (const entry of gitOutput(root, ['ls-tree', '-r', '-z', revision]).toString('utf8').split('\0')) {
                if (entry === '') {
                    continue;
                }
                const tab = entry.indexOf('\t');
                const [mode, type, object] = entry.slice(0, tab).split(' ');
                if (tab === -1 || mode === undefined || type !== 'blob' || object === undefined) {
                    continue;
                }
                entries.set(entry.slice(tab + 1), object);
            }
        }
        return entries;
    };
    const contents = new Map<string, Buffer>();
    return {
        read(relPath) {
            const cached = contents.get(relPath);
            if (cached !== undefined) {
                return cached;
            }
            const bytes = gitOutput(root, ['show', `${revision}:${relPath}`]);
            contents.set(relPath, bytes);
            return bytes;
        },
        identity(relPath) {
            const object = objects().get(relPath);
            if (object === undefined) {
                throw new Error(`Missing Git object for ${relPath} at ${revision}`);
            }
            return object;
        },
        exists(relPath) {
            return objects().has(relPath);
        },
        rustSources(relDir) {
            const prefix = `${relDir}/`;
            return Array.from(objects().keys()).filter((path) => path.startsWith(prefix) && path.endsWith('.rs'));
        },
    };
}

function pathDepClosureInTree(crateDir: string, tree: WasmClosureTree): string[] {
    const seen = new Set<string>();
    const queue: string[] = [crateDir];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || seen.has(current)) {
            continue;
        }
        seen.add(current);
        const cargoToml = tree.read(posix.join(current, 'Cargo.toml')).toString('utf8');
        for (const match of cargoToml.matchAll(pathDepPattern)) {
            const depPath = firstCapture(match, `a path dependency in ${current}/Cargo.toml`);
            queue.push(posix.normalize(posix.join(current, depPath)));
        }
    }
    return [...seen].sort();
}

/**
 * Repo-relative crate directories in `crateDir`'s transitive path-dependency
 * closure in the working tree, including `crateDir` itself. Only workspace path
 * deps are walked; registry deps are pinned by Cargo.lock and covered separately.
 */
function pathDepClosure(crateDir: string): string[] {
    return pathDepClosureInTree(crateDir, workingTreeClosureTree());
}

/** A single [[package]] entry resolved in Cargo.lock. */
type LockPackage = {
    name: string;
    version: string;
    source: string;
    checksum: string;
    dependencies: string[];
};

/** The `[package] name` declared in a crate's Cargo.toml. */
function readCrateName(crateDir: string, tree: WasmClosureTree): string {
    const cargoToml = tree.read(posix.join(crateDir, 'Cargo.toml')).toString('utf8');
    const match = /(?:^|\n)name = "([^"]+)"/.exec(cargoToml);
    if (!match) {
        throw new Error(`No [package] name found in ${crateDir}/Cargo.toml`);
    }
    return firstCapture(match, `the [package] name in ${crateDir}/Cargo.toml`);
}

/** Parse Cargo.lock's [[package]] graph, indexed by crate name (a name may have several versions). */
function parseCargoLock(text: string): Map<string, LockPackage[]> {
    const byName = new Map<string, LockPackage[]>();
    for (const block of text.split('[[package]]').slice(1)) {
        const name = /(?:^|\n)name = "([^"]+)"/.exec(block)?.[1];
        const version = /(?:^|\n)version = "([^"]+)"/.exec(block)?.[1];
        if (name === undefined || version === undefined) {
            continue;
        }
        const dependencies: string[] = [];
        const depsBlock = /(?:^|\n)dependencies = \[([^\]]*)\]/.exec(block);
        for (const dep of (depsBlock?.[1] ?? '').matchAll(/"([^"]+)"/g)) {
            const value = dep[1];
            if (value !== undefined) {
                dependencies.push(value);
            }
        }
        const pkg: LockPackage = {
            name,
            version,
            source: /(?:^|\n)source = "([^"]+)"/.exec(block)?.[1] ?? '',
            checksum: /(?:^|\n)checksum = "([^"]+)"/.exec(block)?.[1] ?? '',
            dependencies,
        };
        const list = byName.get(name) ?? [];
        list.push(pkg);
        byName.set(name, list);
    }
    return byName;
}

/** Resolve a Cargo.lock dependency string (`"name"` | `"name version"` | `"name version (source)"`). */
function resolveLockDep(byName: Map<string, LockPackage[]>, depString: string): LockPackage | undefined {
    const parts = depString.split(' ');
    const name = parts[0] ?? '';
    const version = parts[1];
    const candidates = byName.get(name);
    if (candidates === undefined || candidates.length === 0) {
        return undefined;
    }
    if (version === undefined) {
        return candidates[0];
    }
    return candidates.find((candidate) => candidate.version === version) ?? candidates[0];
}

/**
 * Fingerprint only the Cargo.lock entries in `crateName`'s resolved dependency
 * closure — the crate plus every package transitively reachable through the lock
 * `dependencies` graph. A locked version/checksum change to a dependency this
 * crate actually builds against trips it; a bump confined to an unrelated crate
 * (`sourdaw-native`, `daw-engine`, …) that shares the one workspace lock does not.
 */
function lockClosureFingerprint(crateName: string, lockText: string): string {
    const byName = parseCargoLock(lockText);
    const seen = new Set<string>();
    const closure: LockPackage[] = [];
    const queue: string[] = [crateName];
    while (queue.length > 0) {
        const depString = queue.shift();
        if (depString === undefined) {
            continue;
        }
        const pkg = resolveLockDep(byName, depString);
        if (pkg === undefined) {
            continue;
        }
        const key = `${pkg.name} ${pkg.version}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        closure.push(pkg);
        for (const dep of pkg.dependencies) {
            queue.push(dep);
        }
    }
    closure.sort((left, right) => {
        const leftKey = `${left.name} ${left.version}`;
        const rightKey = `${right.name} ${right.version}`;
        if (leftKey < rightKey) {
            return -1;
        }
        if (leftKey > rightKey) {
            return 1;
        }
        return 0;
    });

    const digest = createHash('sha256');
    for (const pkg of closure) {
        digest.update(`${pkg.name}\0${pkg.version}\0${pkg.source}\0${pkg.checksum}\0${pkg.dependencies.join(',')}\n`);
    }
    return digest.digest('hex');
}

/**
 * Hash every input that determines the compiled cdylib for `crateDir`: the crate
 * and its transitive workspace path-dependency closure (each dep's `src/**` +
 * `Cargo.toml`), each crate's optional build script, the Cargo.lock entries in
 * the resolved dependency closure (the registry + path deps it actually builds
 * against — not the whole lock), and the workspace-root `Cargo.toml`. The root
 * manifest contributes only its profile tables, its workspace package table,
 * any patch/replace table, the resolver line, and the workspace dependency
 * entries the closure resolves, from a canonical rendering
 * (`workspaceManifestFingerprintInput`) — so `[workspace].members`, comments,
 * and unrelated entries there do not change these inputs.
 * `tests/`/`benches/` are excluded — they never reach the cdylib.
 */
function hashCrateClosureInTree(crateDir: string, tree: WasmClosureTree): string {
    const files: string[] = [];
    const usedWorkspaceDependencies = new Set<string>();
    for (const dir of pathDepClosureInTree(crateDir, tree)) {
        files.push(...tree.rustSources(posix.join(dir, 'src')));
        files.push(posix.join(dir, 'Cargo.toml'));
        if (tree.exists(posix.join(dir, 'build.rs'))) {
            files.push(posix.join(dir, 'build.rs'));
        }
        for (const name of workspaceDependencyNames(tree.read(posix.join(dir, 'Cargo.toml')).toString('utf8'))) {
            usedWorkspaceDependencies.add(name);
        }
    }
    files.sort();

    const digest = createHash('sha256');
    for (const file of files) {
        digest.update(file);
        digest.update('\0');
        digest.update(tree.identity(file));
        digest.update('\n');
    }
    digest.update('workspace manifest\0');
    digest.update(
        createHash('sha256')
            .update(
                workspaceManifestFingerprintInput(tree.read('Cargo.toml').toString('utf8'), usedWorkspaceDependencies)
            )
            .digest('hex')
    );
    digest.update('\n');
    digest.update('Cargo.lock closure\0');
    digest.update(lockClosureFingerprint(readCrateName(crateDir, tree), tree.read('Cargo.lock').toString('utf8')));
    digest.update('\n');
    return `sha256:${digest.digest('hex')}`;
}

/**
 * Hash one crate's input closure at a Git revision without touching the working
 * tree. `root` is the repository whose object database is read.
 */
function hashCrateClosureAtRevision(crateDir: string, revision: string, root: string = repoRoot): string {
    return hashCrateClosureInTree(crateDir, gitClosureTree(root, revision));
}

/**
 * The package ids whose input closure differs between two Git revisions. Both
 * sides are read from Git objects, so selection never depends on a manifest
 * value or a second checkout of the base commit.
 */
function changedWasmCrateClosures(baseRevision: string, headRevision: string, root: string = repoRoot): Set<string> {
    const baseTree = gitClosureTree(root, baseRevision);
    const headTree = gitClosureTree(root, headRevision);
    const changed = new Set<string>();
    for (const spec of wasmPackages) {
        if (hashCrateClosureInTree(spec.crateDir, baseTree) !== hashCrateClosureInTree(spec.crateDir, headTree)) {
            changed.add(spec.id);
        }
    }
    return changed;
}

/** The exact `wasm-bindgen` version resolved in Cargo.lock — an independent source. */
function wasmBindgenLockVersion(): string {
    const lock = readFileSync(absolute('Cargo.lock'), 'utf8');
    const match = /\nname = "wasm-bindgen"\nversion = "([^"]+)"/.exec(lock);
    if (!match) {
        throw new Error('Could not find the wasm-bindgen version in Cargo.lock');
    }
    return firstCapture(match, 'the wasm-bindgen version in Cargo.lock');
}

/** The rust toolchain channel pinned in rust-toolchain.toml — an independent source. */
function rustToolchainChannel(): string {
    const toml = readFileSync(absolute('rust-toolchain.toml'), 'utf8');
    const match = /channel\s*=\s*"([^"]+)"/.exec(toml);
    if (!match) {
        throw new Error('Could not find the channel in rust-toolchain.toml');
    }
    return firstCapture(match, 'the channel in rust-toolchain.toml');
}

/** Extract the embedded wasm-bindgen schema id, or throw if the marker is gone. */
function extractSchemaHash(relPath: string): string {
    const text = readFileSync(absolute(relPath)).toString('latin1');
    const match = schemaMarker.exec(text);
    if (!match) {
        throw new Error(`No wasm-bindgen schema marker (__wbindgen_throw_<hash>) found in ${relPath}`);
    }
    return firstCapture(match, `the wasm-bindgen schema marker in ${relPath}`);
}

/** Look up a package spec by id, or throw for an unknown id. */
function packageSpec(id: string): WasmPackageSpec {
    const spec = wasmPackages.find((candidate) => candidate.id === id);
    if (!spec) {
        throw new Error(`Unknown wasm package id: ${id}`);
    }
    return spec;
}

/**
 * Mirror the wasm-pack `.d.ts` into the worklet tree. Each `gen-*-worklet.ts`
 * calls this after writing the worklet `.js`, so the mirrored declaration stays
 * byte-identical to the wasm-pack output.
 */
function regenerateDeclarations(id: string): void {
    const spec = packageSpec(id);
    if (!spec.declarations) {
        return;
    }
    writeFileSync(absolute(spec.declarations.src), readFileSync(absolute(spec.declarations.public), 'utf8'), 'utf8');
}

function buildPackageManifest(spec: WasmPackageSpec): WasmPackageManifest {
    const schemaHashes = new Set(spec.schemaSources.map((file) => extractSchemaHash(file)));
    const [schemaHash] = [...schemaHashes];
    if (schemaHashes.size !== 1 || schemaHash === undefined) {
        const detail = spec.schemaSources.map((file) => `${file}=${extractSchemaHash(file)}`).join(', ');
        throw new Error(`Package ${spec.id} has mismatched wasm-bindgen schema ids: ${detail}`);
    }

    const artifacts: Record<string, string> = {};
    for (const artifact of spec.artifacts) {
        artifacts[artifact] = hashFile(artifact);
    }

    return {
        crate: spec.crateDir,
        schemaHash,
        artifacts,
    };
}

/** Assemble the manifest from the current artifacts and toolchain pins. */
function buildManifest(): WasmManifest {
    const packages: Record<string, WasmPackageManifest> = {};
    for (const spec of wasmPackages) {
        packages[spec.id] = buildPackageManifest(spec);
    }
    return {
        comment:
            'Generated by scripts/gen-wasm-manifest.ts during `pnpm wasm:all`. ' +
            'Do not edit by hand — run `pnpm wasm:verify` to check drift.',
        toolchain: {
            wasmPack: wasmToolchainPins.wasmPack,
            wasmBindgen: wasmBindgenLockVersion(),
            rustToolchain: rustToolchainChannel(),
            wasmOpt: wasmToolchainPins.wasmOpt,
        },
        packages,
    };
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${label} must be a JSON object`);
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
        result[key] = Reflect.get(value, key);
    }
    return result;
}

function requireString(value: unknown, label: string): string {
    if (typeof value !== 'string') {
        throw new TypeError(`${label} must be a string`);
    }
    return value;
}

function requireStringMap(value: unknown, label: string): Record<string, string> {
    const record = requireObject(value, label);
    const result: Record<string, string> = {};
    for (const key of Object.keys(record)) {
        result[key] = requireString(record[key], `${label}.${key}`);
    }
    return result;
}

function parseToolchain(value: unknown): WasmToolchain {
    const record = requireObject(value, 'toolchain');
    return {
        wasmPack: requireString(record.wasmPack, 'toolchain.wasmPack'),
        wasmBindgen: requireString(record.wasmBindgen, 'toolchain.wasmBindgen'),
        rustToolchain: requireString(record.rustToolchain, 'toolchain.rustToolchain'),
        wasmOpt: requireString(record.wasmOpt, 'toolchain.wasmOpt'),
    };
}

function parsePackageManifest(value: unknown, label: string): WasmPackageManifest {
    const record = requireObject(value, label);
    return {
        crate: requireString(record.crate, `${label}.crate`),
        schemaHash: requireString(record.schemaHash, `${label}.schemaHash`),
        artifacts: requireStringMap(record.artifacts, `${label}.artifacts`),
    };
}

/** Read and structurally validate the committed manifest (no unchecked casts). */
function readManifest(): WasmManifest {
    const raw = readFileSync(manifestPath, 'utf8');
    const root = requireObject(JSON.parse(raw), 'manifest');
    const packagesRecord = requireObject(root.packages, 'manifest.packages');
    const packages: Record<string, WasmPackageManifest> = {};
    for (const key of Object.keys(packagesRecord)) {
        packages[key] = parsePackageManifest(packagesRecord[key], `manifest.packages.${key}`);
    }
    return {
        comment: requireString(root.comment, 'manifest.comment'),
        toolchain: parseToolchain(root.toolchain),
        packages,
    };
}

export const wasmArtifacts = {
    repoRoot,
    manifestPath,
    pinnedToolchain: wasmToolchainPins,
    packages: wasmPackages,
    absolute,
    hashFile,
    hashCrateClosureAtRevision,
    changedWasmCrateClosures,
    pathDepClosure,
    workspaceManifestFingerprintInput,
    workspaceDependencyNames,
    extractSchemaHash,
    wasmBindgenLockVersion,
    rustToolchainChannel,
    buildManifest,
    readManifest,
    regenerateDeclarations,
};
