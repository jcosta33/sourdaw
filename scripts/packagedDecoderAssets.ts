import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';

import type { Plugin } from 'vite';

import { wasmArtifacts } from './wasm-artifacts.ts';

/** Check the public decoder pair after Vite copies it into the renderer output. */
export function packagedDecoderAssets(): Plugin {
    let outDir: string;
    return {
        name: 'sourdaw-packaged-decoder-assets',
        apply: 'build',
        configResolved(config) {
            outDir = resolve(config.root, config.build.outDir);
        },
        writeBundle() {
            const decoder = wasmArtifacts.packages.find((item) => item.id === 'daw-wasm-decoder');
            if (!decoder) throw new Error('Missing daw-wasm-decoder package declaration');
            const manifest = wasmArtifacts.readManifest();
            for (const source of decoder.schemaSources) {
                const expected = manifest.packages[decoder.id]?.artifacts[source];
                if (!expected) throw new Error(`Missing decoder manifest digest for ${source}`);
                const output = resolve(outDir, relative('public', source));
                let actual: Buffer;
                try {
                    actual = readFileSync(output);
                } catch (cause) {
                    throw new Error(`Cannot read packaged decoder asset: ${output}`, { cause });
                }
                const digest = `sha256:${createHash('sha256').update(actual).digest('hex')}`;
                if (digest !== expected) {
                    throw new Error(`Packaged decoder asset differs from manifest for ${source}: ${output}`);
                }
            }
        },
    };
}
