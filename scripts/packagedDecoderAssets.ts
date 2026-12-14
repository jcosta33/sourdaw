import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';

import type { Plugin } from 'vite';

import { wasmArtifacts } from './wasm-artifacts.ts';

/** Check the public decoder pair in a completed renderer output. */
export function verifyPackagedDecoderAssets(outDir: string): void {
    const decoder = wasmArtifacts.packages.find((item) => item.id === 'daw-wasm-decoder');
    if (!decoder) {
        throw new Error('Missing daw-wasm-decoder package declaration');
    }
    const manifest = wasmArtifacts.readManifest();
    for (const source of decoder.schemaSources) {
        const expected = manifest.packages[decoder.id]?.artifacts[source];
        if (!expected) {
            throw new Error(`Missing decoder manifest digest for ${source}`);
        }
        const output = resolve(outDir, relative('public', source));
        let actual: Buffer;
        try {
            actual = readFileSync(output);
        } catch (error) {
            throw new Error(`Cannot read packaged decoder asset: ${output}`, { cause: error });
        }
        const digest = `sha256:${createHash('sha256').update(actual).digest('hex')}`;
        if (digest !== expected) {
            throw new Error(`Packaged decoder asset differs from manifest for ${source}: ${output}`);
        }
    }
}

/** Verify after Vite copies public assets; shared E2E verifies after its deferred copy. */
export function packagedDecoderAssets(): Plugin {
    let outDir: string;
    let copyPublicDir: boolean;
    return {
        name: 'sourdaw-packaged-decoder-assets',
        apply: 'build',
        configResolved(config) {
            outDir = resolve(config.root, config.build.outDir);
            copyPublicDir = config.build.copyPublicDir;
        },
        writeBundle() {
            if (copyPublicDir) {
                verifyPackagedDecoderAssets(outDir);
            }
        },
    };
}
