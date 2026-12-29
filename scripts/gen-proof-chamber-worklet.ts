#!/usr/bin/env node
/**
 * Generates the worklet bundle from the wasm-pack output: prepends the
 * shared AudioWorklet-scope polyfills, rewrites the async-init URL to a
 * served path, and mirrors the wasm-pack declarations.
 *
 * Worklet processors never call async init(); they use initSync() with
 * pre-fetched bytes.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { wasmArtifacts } from './wasm-artifacts.ts';
import { WORKLET_POLYFILLS } from './workletPolyfills.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcFile = join(root, 'public/wasm/proof-chamber/proof_chamber.js');
const destFile = join(root, 'src/modules/AudioEngine/wasm/proof_chamber.js');

const generated = readFileSync(srcFile, 'utf8');

// Rewrite the async-init URL to a served string path so Vite doesn't try to
// bundle the .wasm from the source tree. `String.replace` silently no-ops when
// the needle is absent, so assert the wasm-bindgen async-init line matched
// exactly once; an output-format change must fail loudly here rather than ship
// the co-located binary path.
const needle = "module_or_path = new URL('proof_chamber_bg.wasm', import.meta.url);";
const replacement = "module_or_path = '/wasm/proof-chamber/proof_chamber_bg.wasm'; // served from public/";
const occurrences = generated.split(needle).length - 1;
if (occurrences !== 1) {
    throw new Error(
        `gen-proof-chamber-worklet: expected exactly 1 wasm-bindgen async-init URL line to rewrite, found ${occurrences}. ` +
            `The wasm-bindgen output format changed — update the needle in this script before regenerating.`
    );
}
const worklet = generated.split(needle).join(replacement);

writeFileSync(destFile, WORKLET_POLYFILLS + worklet, 'utf8');
wasmArtifacts.regenerateDeclarations('proof-chamber');
console.log(`✓ Generated ${destFile} (+ mirrored declarations)`);
