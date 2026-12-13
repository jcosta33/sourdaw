import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { loadWasmDecoderModule } from '../loadWasmDecoderModule';

const loaderSource = readFileSync(
    resolve('src/modules/AudioEngine/repositories/audioDecoding/wasmDecoding/loadWasmDecoderModule.ts'),
    'utf8'
);

const wasmDecoderUrlAssignment =
    /const\s+wasmDecoderUrl\s*=\s*new URL\(\s*'wasm\/daw-wasm-decoder\/daw_wasm_decoder\.js',\s*globalThis\.location\.href\s*\)\.href/;

const viteIgnoreImport = /import\(\s*\/\*\s*@vite-ignore\s*\*\/\s*wasmDecoderUrl\s*\)/;

describe('loadWasmDecoderModule', () => {
    it('should construct the public glue URL at runtime before importing it', () => {
        expect(loadWasmDecoderModule).toBeTypeOf('function');
        expect(loaderSource).toMatch(wasmDecoderUrlAssignment);
        expect(loaderSource).toMatch(viteIgnoreImport);
        expect(loaderSource).not.toMatch(/import\([^)]*['"`]\/(?:public\/)?wasm\//s);
    });

    it('rejects a decoy URL when wasmDecoderUrl is assigned from the wrong path', () => {
        const hybridLoaderSource = `
            new URL('wasm/daw-wasm-decoder/daw_wasm_decoder.js', globalThis.location.href).href;
            const wasmDecoderUrl = new URL('wasm/wrong.js', globalThis.location.href).href;
            return (await import(/* @vite-ignore */ wasmDecoderUrl)) as WasmDecoderModule;
        `;

        expect(hybridLoaderSource).toMatch(viteIgnoreImport);
        expect(hybridLoaderSource).not.toMatch(wasmDecoderUrlAssignment);
    });
});

describe('packaged decoder runtime', () => {
    it('loads the real glue and sibling binary under a nested deployment path', () => {
        const root = mkdtempSync(resolve('.decoder-runtime-'));
        try {
            const nested = join(root, 'nested');
            const directory = join(nested, 'wasm/daw-wasm-decoder');
            cpSync(resolve('public/wasm/daw-wasm-decoder'), directory, { recursive: true });
            const loader = join(root, 'loader.ts');
            const run = (source: string) => {
                writeFileSync(loader, source);
                const program = `
                    import { readFile } from 'node:fs/promises';
                    import { fileURLToPath } from 'node:url';
                    globalThis.location = { href: ${JSON.stringify(pathToFileURL(join(nested, 'index.html')).href)} };
                    // Node cannot fetch file URLs. Keep URL resolution and actual binary bytes intact.
                    globalThis.fetch = async (url) => new Response(await readFile(fileURLToPath(url)), {
                        headers: { 'Content-Type': 'application/wasm' }
                    });
                    const { loadWasmDecoderModule } = await import(${JSON.stringify(pathToFileURL(loader).href)});
                    const module = await loadWasmDecoderModule();
                    await module.default();
                    if (typeof module.decode_audio_bytes !== 'function') throw new Error('decoder export missing');
                `;
                return spawnSync(process.execPath, ['--input-type=module', '-e', program], {
                    encoding: 'utf8',
                    timeout: 5000,
                });
            };
            const valid = run(loaderSource);
            expect(valid.error).toBeUndefined();
            expect(valid.status, valid.stderr).toBe(0);
            rmSync(join(directory, 'daw_wasm_decoder.js'));
            const missingGlue = run(loaderSource);
            expect(missingGlue.error).toBeUndefined();
            expect(missingGlue.status).not.toBe(0);
            expect(missingGlue.stderr).toContain('daw_wasm_decoder.js');
            cpSync(resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'), join(directory, 'daw_wasm_decoder.js'));
            rmSync(join(directory, 'daw_wasm_decoder_bg.wasm'));
            const missingBinary = run(loaderSource);
            expect(missingBinary.error).toBeUndefined();
            expect(missingBinary.status).not.toBe(0);
            expect(missingBinary.stderr).toContain('daw_wasm_decoder_bg.wasm');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
