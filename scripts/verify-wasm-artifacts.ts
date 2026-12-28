#!/usr/bin/env node
/**
 * `pnpm wasm:verify` — deterministic integrity gate for the generated Rust→WASM
 * artifacts (WB-1). It reads the fingerprint manifest written by
 * `gen-wasm-manifest.ts` and never reads crate source:
 *
 *  1. Toolchain pin — wasm-pack / wasm-opt are checked against pinned constants,
 *     wasm-bindgen against the version resolved in `Cargo.lock`, and the rust
 *     channel against `rust-toolchain.toml`; each crate's `Cargo.toml` must pin
 *     wasm-bindgen exactly to the Cargo.lock version (WB-8).
 *  2. Schema pairing — the `.js` glue and the `_bg.wasm` binary of each package
 *     must share one wasm-bindgen schema id (the #657 / WB-2 drift signature).
 *  3. Artifact integrity — every committed artifact must match its recorded
 *     hash; a hand-edited or half-regenerated artifact fails here.
 *  4. Stray-binary guard — no `_bg.wasm` may live anywhere under the src worklet
 *     glue tree (permanently closes the WB-2 twin).
 *  5. Internal package metadata — every served package stays private and carries
 *     the project license.
 *
 * Freshness — whether the committed artifacts were built from the current crate
 * sources — is proven by required PR validation: it rebuilds affected packages
 * from the PR head with the pinned toolchain and compares generated output with
 * the committed files.
 *
 * Exit code 0 = clean, 1 = drift (with a per-check report). Runnable locally and
 * by agents as part of verification; no rebuild, no network, no toolchain calls.
 */

import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PROJECT_LICENSE_ID } from './checkProjectLicense.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';
import { wasmArtifacts, type WasmManifest } from './wasm-artifacts.ts';

const failures: string[] = [];

function fail(message: string): void {
    failures.push(message);
}

function readCargoToml(crateDir: string): string {
    return readFileSync(wasmArtifacts.absolute(join(crateDir, 'Cargo.toml')), 'utf8');
}

function checkToolchain(manifest: WasmManifest): void {
    const pinned = wasmArtifacts.pinnedToolchain;
    const recorded = manifest.toolchain;

    // Constants with no independent in-repo source to verify against.
    if (recorded.wasmPack !== pinned.wasmPack) {
        fail(`toolchain.wasmPack: manifest records "${recorded.wasmPack}" but the pin is "${pinned.wasmPack}"`);
    }
    if (recorded.wasmOpt !== pinned.wasmOpt) {
        fail(`toolchain.wasmOpt: manifest records "${recorded.wasmOpt}" but the pin is "${pinned.wasmOpt}"`);
    }

    // Independent sources: Cargo.lock for wasm-bindgen, rust-toolchain.toml for the channel.
    const lockWasmBindgen = wasmArtifacts.wasmBindgenLockVersion();
    if (recorded.wasmBindgen !== lockWasmBindgen) {
        fail(
            `toolchain.wasmBindgen: manifest records "${recorded.wasmBindgen}" but Cargo.lock resolves "${lockWasmBindgen}"`
        );
    }
    const channel = wasmArtifacts.rustToolchainChannel();
    if (recorded.rustToolchain !== channel) {
        fail(
            `toolchain.rustToolchain: manifest records "${recorded.rustToolchain}" but rust-toolchain.toml pins "${channel}"`
        );
    }

    // Each wasm crate must pin wasm-bindgen exactly to the Cargo.lock version.
    const crateWasmBindgen = /wasm-bindgen\s*=\s*"([^"]+)"/;
    const expected = `=${lockWasmBindgen}`;
    for (const spec of wasmArtifacts.packages) {
        const cargoToml = readCargoToml(spec.crateDir);
        const match = crateWasmBindgen.exec(cargoToml);
        if (!match) {
            fail(`${spec.crateDir}/Cargo.toml: no wasm-bindgen dependency declaration found`);
            continue;
        }
        if (match[1] !== expected) {
            fail(
                `${spec.crateDir}/Cargo.toml: wasm-bindgen is "${match[1]}" but must be pinned exactly to "${expected}"`
            );
        }
    }
}

function checkPackages(manifest: WasmManifest): void {
    for (const spec of wasmArtifacts.packages) {
        const recorded = manifest.packages[spec.id];
        if (!recorded) {
            fail(`package "${spec.id}" is missing from the manifest`);
            continue;
        }

        // Schema pairing: every glue/binary must carry the manifest's schema id.
        for (const source of spec.schemaSources) {
            const actual = safeSchema(source);
            if (actual === null) {
                continue;
            }
            if (actual !== recorded.schemaHash) {
                fail(
                    `${source}: wasm-bindgen schema "${actual}" != package "${spec.id}" schema "${recorded.schemaHash}" ` +
                        `(glue/binary drift — regenerate with \`pnpm ${spec.buildScript} && pnpm wasm:manifest\`)`
                );
            }
        }

        // Artifact integrity: hand-edited or half-regenerated committed artifact.
        for (const artifact of spec.artifacts) {
            const expectedHash = recorded.artifacts[artifact];
            if (!expectedHash) {
                fail(`${artifact}: not recorded in the manifest for package "${spec.id}"`);
                continue;
            }
            const actualHash = safeHash(artifact);
            if (actualHash === null) {
                fail(`${artifact}: recorded in the manifest but missing on disk`);
                continue;
            }
            if (actualHash !== expectedHash) {
                fail(`${artifact}: content hash ${actualHash} != manifest ${expectedHash} (artifact drift)`);
            }
        }
    }
}

function checkNoStrayBinaries(): void {
    collectStrayBinaries('src/modules/AudioEngine/wasm');
}

export type WasmPackageMetadata = {
    private?: unknown;
    license?: unknown;
};

export function readWasmPackageMetadata(path: string): WasmPackageMetadata {
    return parseJsonWithUniqueKeys<WasmPackageMetadata>(readFileSync(path, 'utf8'), path);
}

export function validateWasmPackageMetadata(path: string, metadata: WasmPackageMetadata): string[] {
    const errors: string[] = [];
    if (metadata.private !== true) {
        errors.push(`${path}: internal WASM package must set private: true`);
    }
    if (metadata.license !== PROJECT_LICENSE_ID) {
        errors.push(`${path}: internal WASM package must set license: ${PROJECT_LICENSE_ID}`);
    }
    return errors;
}

function checkInternalPackages(): void {
    for (const spec of wasmArtifacts.packages) {
        const path = `public/wasm/${spec.id}/package.json`;
        try {
            const metadata = readWasmPackageMetadata(wasmArtifacts.absolute(path));
            for (const error of validateWasmPackageMetadata(path, metadata)) {
                fail(error);
            }
        } catch (error) {
            fail(
                `${path}: cannot validate internal package metadata (${error instanceof Error ? error.message : String(error)})`
            );
        }
    }
}

function collectStrayBinaries(relDir: string): void {
    for (const entry of readdirSync(wasmArtifacts.absolute(relDir), { withFileTypes: true })) {
        const relPath = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
            collectStrayBinaries(relPath);
            continue;
        }
        if (entry.name.endsWith('_bg.wasm')) {
            fail(
                `${relPath}: no _bg.wasm may be tracked under the worklet glue tree — ` +
                    `the binary is served from public/wasm/ (WB-2)`
            );
        }
    }
}

function safeSchema(relPath: string): string | null {
    try {
        return wasmArtifacts.extractSchemaHash(relPath);
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return null;
    }
}

function safeHash(relPath: string): string | null {
    try {
        return wasmArtifacts.hashFile(relPath);
    } catch {
        return null;
    }
}

function run(): void {
    let manifest: WasmManifest;
    try {
        manifest = wasmArtifacts.readManifest();
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`✗ wasm:verify — cannot read ${wasmArtifacts.manifestPath}: ${detail}`);
        console.error('  Run `pnpm wasm:all` (or `node scripts/gen-wasm-manifest.ts`).');
        process.exit(1);
    }

    checkToolchain(manifest);
    checkPackages(manifest);
    checkNoStrayBinaries();
    checkInternalPackages();

    if (failures.length > 0) {
        console.error(`✗ wasm:verify — ${failures.length} drift issue(s):`);
        for (const message of failures) {
            console.error(`  • ${message}`);
        }
        console.error('\nRegenerate the affected package(s) with `pnpm wasm:all`, then commit the updated artifacts.');
        process.exit(1);
    }

    console.log(
        `✓ wasm:verify — ${wasmArtifacts.packages.length} packages intact (schema, artifacts, toolchain, metadata).`
    );
}

if (process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
    run();
}
