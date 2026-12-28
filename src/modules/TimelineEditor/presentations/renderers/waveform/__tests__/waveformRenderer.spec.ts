import { afterEach, describe, expect, it } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawWaveform } from '../waveformRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

const canvas2d = (): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        throw new Error('expected the 2d canvas stub');
    }
    return { canvas, ctx };
};

describe('drawWaveform fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('draws the empty-clip hint in the app sans font at its size weight', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const { canvas, ctx } = canvas2d();

        drawWaveform({
            canvas,
            width: 200,
            height: 40,
            devicePixelRatio: 1,
            peaks: new Float32Array(0),
            hasBuffer: false,
            beatWidth: 20,
            warpState: { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null },
        });

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });
});
