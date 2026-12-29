#!/usr/bin/env node
/**
 * Generates the worklet-side `scoring` module from the wasm-pack output.
 *
 * Run automatically as part of the scoring wasm build, and manually after
 * editing the generated artifact during development.
 *
 * It reads the wasm-pack generated JavaScript, prepends the shared
 * AudioWorklet-scope polyfills for TextDecoder/TextEncoder/FinalizationRegistry,
 * and replaces the async-init module URL with a served string path so Vite does
 * not try to bundle the wasm from the source tree (it only exists in the public
 * tree and is served statically). The async init() is never called from worklet
 * processors — they always use initSync() with pre-fetched bytes. It then writes
 * the result into the worklet tree and mirrors the wasm-pack declarations
 * unchanged.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { wasmArtifacts } from './wasm-artifacts.ts';
import { WORKLET_POLYFILLS } from './workletPolyfills.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcFile = join(root, 'public/wasm/scoring/scoring.js');
const destFile = join(root, 'src/modules/AudioEngine/wasm/scoring.js');

const generated = readFileSync(srcFile, 'utf8');

// Rewrite the wasm-bindgen async-init URL to a served string path so Vite doesn't
// try to bundle the wasm from the source tree (it only exists in the public tree).
// `String.replace` silently no-ops when the needle is absent, so assert the
// wasm-bindgen async-init line matched exactly once; a wasm-bindgen output-format
// change must fail loudly here rather than silently ship an unbundled wasm URL.
const needle = "module_or_path = new URL('scoring_bg.wasm', import.meta.url);";
const replacement = "module_or_path = '/wasm/scoring/scoring_bg.wasm'; // served from public/";
const occurrences = generated.split(needle).length - 1;
if (occurrences !== 1) {
    throw new Error(
        `gen-scoring-worklet: expected exactly 1 wasm-bindgen async-init URL line to rewrite, found ${occurrences}. ` +
            `The wasm-bindgen output format changed — update the needle in this script before regenerating.`
    );
}
const worklet = generated.split(needle).join(replacement);

writeFileSync(destFile, WORKLET_POLYFILLS + worklet, 'utf8');
wasmArtifacts.regenerateDeclarations('scoring');
console.log(`✓ Generated ${destFile} (+ mirrored declarations)`);
