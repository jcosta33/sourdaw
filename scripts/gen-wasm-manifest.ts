#!/usr/bin/env node
/**
 * Writes public/wasm/manifest.json — the committed record of every generated
 * wasm artifact's byte digest, its wasm-bindgen schema id, and the pinned
 * generation toolchain.
 *
 * Runs as the final step of `pnpm wasm:all`, immediately after the four
 * `wasm-pack` builds, so the manifest is stamped by the same toolchain that
 * produced the artifacts. It is a pure function of the current artifacts and
 * toolchain pins: it records no crate-source provenance. Freshness against the
 * crate sources is proven by the required PR validation job that rebuilds
 * affected packages and compares the generated output with the committed files.
 *
 * The installed `wasm-pack` is asserted against the pin here: the manifest can
 * only be honestly stamped by the pinned CLI, which bundles the pinned
 * `wasm-opt` and drives the pinned `wasm-bindgen` schema version (WB-8).
 */

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

import { wasmArtifacts } from './wasm-artifacts.ts';

function installedWasmPackVersion(): string {
    const raw = execFileSync('wasm-pack', ['--version'], { encoding: 'utf8' }).trim();
    // `wasm-pack 0.15.1` → `0.15.1`
    const match = /wasm-pack\s+(\S+)/.exec(raw);
    const version = match?.[1];
    if (version === undefined) {
        throw new Error(`Could not parse wasm-pack version from: ${raw}`);
    }
    return version;
}

if (process.argv.length > 2) {
    throw new Error(`gen-wasm-manifest.ts takes no arguments; use \`pnpm wasm:manifest\` after rebuilding packages.`);
}

const pinned = wasmArtifacts.pinnedToolchain;
const installed = installedWasmPackVersion();
if (installed !== pinned.wasmPack) {
    throw new Error(
        `wasm-pack ${installed} is installed but the manifest pin is ${pinned.wasmPack}. ` +
            `Regenerating with a different wasm-pack produces a different schema/binary — ` +
            `install wasm-pack ${pinned.wasmPack} (e.g. cargo binstall wasm-pack@${pinned.wasmPack}) and re-run.`
    );
}

const manifest = wasmArtifacts.buildManifest();
writeFileSync(wasmArtifacts.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`✓ Wrote ${wasmArtifacts.manifestPath} (${Object.keys(manifest.packages).length} packages)`);
