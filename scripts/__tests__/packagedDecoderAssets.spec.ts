// @vitest-environment node
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { build, loadConfigFromFile } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

import { packagedDecoderAssets } from '../packagedDecoderAssets';

const roots: string[] = [];
const source = resolve('public/wasm/daw-wasm-decoder');
const pair = ['daw_wasm_decoder.js', 'daw_wasm_decoder_bg.wasm'] as const;

afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(change?: (directory: string) => void, verify = true) {
    const root = mkdtempSync(resolve('.decoder-fixture-'));
    roots.push(root);
    const publicDir = join(root, 'public');
    const directory = join(publicDir, 'wasm/daw-wasm-decoder');
    cpSync(source, directory, { recursive: true });
    change?.(directory);
    const entry = join(root, 'entry.js');
    writeFileSync(entry, 'export default 1;');
    await build({
        configFile: false,
        root: process.cwd(),
        publicDir,
        plugins: verify ? [packagedDecoderAssets()] : [],
        build: { outDir: join(root, 'out'), emptyOutDir: true, rollupOptions: { input: entry } },
        logLevel: 'silent',
    });
}

describe('packaged decoder assets', () => {
    it('registers the verifier in the production Vite config', async () => {
        const config = await loadConfigFromFile({ command: 'build', mode: 'production' });
        expect(config?.config.plugins).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'sourdaw-packaged-decoder-assets' })])
        );
    });

    it('accepts the copied production pair', async () => {
        await expect(fixture()).resolves.toBeUndefined();
    });

    it('demonstrates Vite alone accepts a missing copied binary', async () => {
        await expect(fixture((directory) => rmSync(join(directory, pair[1])), false)).resolves.toBeUndefined();
    });

    for (const name of pair) {
        it(`rejects a missing ${name}`, async () => {
            await expect(fixture((directory) => rmSync(join(directory, name)))).rejects.toThrow(
                new RegExp(`Cannot read packaged decoder asset: .*${name.replaceAll('.', '\\.')}`)
            );
        });
        it(`rejects a changed ${name}`, async () => {
            await expect(
                fixture((directory) => {
                    const path = join(directory, name);
                    const bytes = readFileSync(path);
                    bytes[bytes.length - 1] ^= 1;
                    writeFileSync(path, bytes);
                })
            ).rejects.toThrow(`Packaged decoder asset differs from manifest for public/wasm/daw-wasm-decoder/${name}`);
        });
    }
});
