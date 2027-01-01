import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';

import {
    NATIVE_OFFLINE_RENDER_MAX_FRAMES,
    NATIVE_OFFLINE_SECTION_FRAMES,
} from '../../../repositories/nativeGraph/nativeOfflineRenderFrames';
import { MIN_RENDER_TIMEOUT_MS, RENDER_TIMEOUT_MULTIPLIER, YIELD_EVERY_N_NOTES } from '../constants';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../../../../');

const NATIVE_GRAPH_OFFLINE_SOURCE = 'crates/sourdaw-native/src/commands/graph/offline.rs';
const NATIVE_OFFLINE_SOURCE = 'crates/daw-engine/src/offline.rs';

/** The native render's own one-shot bound, read out of the source the addon compiles. */
function nativeOfflineRenderCeiling(): number {
    const source = readFileSync(join(REPO_ROOT, NATIVE_GRAPH_OFFLINE_SOURCE), 'utf8');
    const expression = /^(?:pub(?:\([a-z: ]+\))? )?const MAX_OFFLINE_RENDER_FRAMES: usize = ([\d_ *]+);$/m.exec(
        source
    )?.[1];
    if (expression === undefined) {
        throw new Error(`${NATIVE_GRAPH_OFFLINE_SOURCE} no longer declares MAX_OFFLINE_RENDER_FRAMES as a product`);
    }
    return expression
        .split('*')
        .map((factor) => Number(factor.trim().replaceAll('_', '')))
        .reduce((product, factor) => product * factor, 1);
}

/** The fixed section size the native sectioned render replies in, read from the same source. */
function nativeOfflineSectionFrames(): number {
    const source = readFileSync(join(REPO_ROOT, NATIVE_GRAPH_OFFLINE_SOURCE), 'utf8');
    const expression = /^(?:pub(?:\([a-z]+\))? )?const OFFLINE_SECTION_FRAMES: usize = ([\d_ *]+);$/m.exec(source)?.[1];
    if (expression === undefined) {
        throw new Error(`${NATIVE_GRAPH_OFFLINE_SOURCE} no longer declares OFFLINE_SECTION_FRAMES as a product`);
    }
    return expression
        .split('*')
        .map((factor) => Number(factor.trim().replaceAll('_', '')))
        .reduce((product, factor) => product * factor, 1);
}

/** The offline render's block grain, read from the engine source the addon compiles. */
function nativeOfflineBlockFrames(): number {
    const source = readFileSync(join(REPO_ROOT, NATIVE_OFFLINE_SOURCE), 'utf8');
    const expression = /^pub const OFFLINE_BLOCK_FRAMES: usize = ([\d_ *]+);$/m.exec(source)?.[1];
    if (expression === undefined) {
        throw new Error(`${NATIVE_OFFLINE_SOURCE} no longer declares OFFLINE_BLOCK_FRAMES as a product`);
    }
    return expression
        .split('*')
        .map((factor) => Number(factor.trim().replaceAll('_', '')))
        .reduce((product, factor) => product * factor, 1);
}

describe('offlineRender/constants', () => {
    it('should export expected numeric guards', () => {
        expect(MIN_RENDER_TIMEOUT_MS).toBe(60_000);
        expect(RENDER_TIMEOUT_MULTIPLIER).toBe(10);
        expect(YIELD_EVERY_N_NOTES).toBe(200);
    });

    it('keeps the native one-shot frame bound equal to the one the native render enforces', () => {
        expect(NATIVE_OFFLINE_RENDER_MAX_FRAMES).toBe(nativeOfflineRenderCeiling());
    });

    it('keeps the native section size equal to the frames one sectioned reply carries', () => {
        expect(NATIVE_OFFLINE_SECTION_FRAMES).toBe(nativeOfflineSectionFrames());
    });

    it('keeps a section a whole number of offline blocks', () => {
        expect(NATIVE_OFFLINE_SECTION_FRAMES % nativeOfflineBlockFrames()).toBe(0);
    });
});
