import { afterEach, describe, expect, it } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawBeatRuler } from '../gridRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

describe('drawBeatRuler fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('labels bars in the app sans font at its size weight, never bold', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 20, gridSnap: 1 });

        expect(ctx.font).toBe(`500 9px ${SANS_LIST}`);
    });
});
