import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawLaneGround, prepareLaneCanvas } from '../laneCanvas';

const scroller = (clientWidth: number): HTMLDivElement => {
    const element = document.createElement('div');
    Object.defineProperty(element, 'clientWidth', { value: clientWidth });
    return element;
};

describe('prepareLaneCanvas width', () => {
    it.each([
        { lead: 5, width: 800 },
        { lead: undefined, width: 805 },
    ])('paints $width px of an 805px scroller with a lead of $lead', ({ lead, width }) => {
        const canvas = document.createElement('canvas');

        const surface = prepareLaneCanvas({
            canvas,
            container: document.createElement('div'),
            scrollElement: scroller(805),
            lead,
        });

        expect(surface?.viewportWidth).toBe(width);
        expect(canvas.style.width).toBe(`${width}px`);
    });
});

describe('drawLaneGround song grid origin', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--color-piano-roll-line-bar');
        document.documentElement.style.removeProperty('--color-piano-roll-line-beat');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('draws bar and beat lines aligned to gridOriginBeat without negative x positions', () => {
        document.documentElement.style.setProperty('--color-piano-roll-line-bar', '#111111');
        document.documentElement.style.setProperty('--color-piano-roll-line-beat', '#222222');
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new TypeError('expected the 2d canvas stub');
        }
        const lines: Array<{ style: unknown; x: number }> = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((x, _y, width, height) => {
            if (width === 1 && height === 80) {
                lines.push({ style: ctx.fillStyle, x });
            }
        });

        drawLaneGround({
            ctx,
            dpr: 1,
            height: 80,
            viewportWidth: 160,
            scrollPx: 0,
            beatWidth: 40,
            midY: 40,
            gridOriginBeat: 5.37,
        });

        expect(lines).toContainEqual({ style: '#222222', x: 25 });
        expect(lines).toContainEqual({ style: '#222222', x: 65 });
        expect(lines).toContainEqual({ style: '#111111', x: 105 });
        expect(lines).toContainEqual({ style: '#222222', x: 145 });
        for (const line of lines) {
            expect(line.x).toBeGreaterThanOrEqual(0);
        }
    });
});
