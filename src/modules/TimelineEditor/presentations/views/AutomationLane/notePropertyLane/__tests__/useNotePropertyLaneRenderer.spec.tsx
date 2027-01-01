import { type ReactElement, useRef } from 'react';

import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { useNotePropertyLaneRenderer } from '../useNotePropertyLaneRenderer';

const FIRST_SANS = "'First Sans', sans-serif";
const LATER_SANS = "'Later Sans', sans-serif";

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const setSansToken = (value: string): void => {
    document.documentElement.style.setProperty('--font-sans', value);
    resetResolvedTokenCache();
};

const stubFonts = (): EventTarget => {
    const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    return fonts;
};

function LaneHost(): ReactElement {
    const scrollRef = useRef<HTMLElement | null>(null);
    const { containerRef, canvasRef } = useNotePropertyLaneRenderer({
        scrollRef,
        laneNotes: [],
        selectedNoteIds: new Set(),
        beatWidth: 40,
        colorForClip: () => '#ffffff',
        getValue: () => 0,
        label: 'Velocity',
    });
    return (
        <div
            ref={(element) => {
                // jsdom has no layout; the lane draws nothing into a zero-width viewport.
                if (element) {
                    Object.defineProperty(element, 'clientWidth', { value: 200 });
                }
                scrollRef.current = element;
            }}
        >
            <div ref={containerRef}>
                <canvas ref={canvasRef} />
            </div>
        </div>
    );
}

describe('useNotePropertyLaneRenderer fonts', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
        vi.restoreAllMocks();
    });

    it('repaints its empty-lane hint in the app sans font once fonts finish loading', () => {
        setSansToken(FIRST_SANS);
        const fonts = stubFonts();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('expected the 2d canvas stub');
        }
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        render(<LaneHost />);
        expect(ctx.font).toContain('First Sans');

        setSansToken(LATER_SANS);
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(ctx.font).toContain('Later Sans');
    });

    it('repaints its ground in the new lane colour when the theme changes', async () => {
        const root = document.documentElement.style;
        root.setProperty('--color-piano-roll-lane', '#010203');
        resetResolvedTokenCache();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new TypeError('expected the 2d canvas stub');
        }
        const fills: CanvasRenderingContext2D['fillStyle'][] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation(() => {
            fills.push(ctx.fillStyle);
        });
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        render(<LaneHost />);
        expect(fills).toContain('#010203');

        root.setProperty('--color-piano-roll-lane', '#040506');

        await waitFor(() => expect(fills).toContain('#040506'));
        root.removeProperty('--color-piano-roll-lane');
    });
});
