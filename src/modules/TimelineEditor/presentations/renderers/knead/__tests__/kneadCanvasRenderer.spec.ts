import { afterEach, describe, expect, it } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawKneadCanvas } from '../kneadCanvasRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

describe('drawKneadCanvas fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('draws the empty message in the resolved app sans font, not a CSS variable', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }

        drawKneadCanvas(ctx, {
            width: 200,
            height: 80,
            backingWidth: 200,
            pixelsPerSecond: 100,
            window: { startSeconds: 0, durationSeconds: 2 },
            kneadState: undefined,
            contour: undefined,
            hoveredBlobId: null,
            draggedBlobId: null,
            backgroundColor: '#000',
            accentColor: '#f80',
            playheadX: null,
        });

        expect(ctx.font).toBe(`500 12px ${SANS_LIST}`);
    });
});
