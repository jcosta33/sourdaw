import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The committed wasm binaries, compiled once per test process, keyed by the
 * URL the app fetches them from. A spec that drives a real engine reads the
 * bytes the app ships rather than a mock of what they compute.
 */
const SHIPPED_WASM_FILES: Readonly<Record<string, string>> = {
    '/wasm/daw-dsp/daw_dsp_bg.wasm': 'public/wasm/daw-dsp/daw_dsp_bg.wasm',
    '/wasm/proof-chamber/proof_chamber_bg.wasm': 'public/wasm/proof-chamber/proof_chamber_bg.wasm',
};

const compiled = new Map<string, WebAssembly.Module>();

export function shippedWasmModule(url: string): WebAssembly.Module {
    const cached = compiled.get(url);
    if (cached) {
        return cached;
    }
    const file = SHIPPED_WASM_FILES[url];
    if (file === undefined) {
        throw new Error(`No shipped wasm binary is served at ${url}`);
    }
    const module = new WebAssembly.Module(readFileSync(resolve(process.cwd(), file)));
    compiled.set(url, module);
    return module;
}
