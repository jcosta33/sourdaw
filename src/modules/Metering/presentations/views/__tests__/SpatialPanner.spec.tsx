import { render } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { SCREEN_INSET_PX } from '../../renderers/screenPalette';
import { SpatialPanner } from '../SpatialPanner';

describe('SpatialPanner', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should mount a canvas', () => {
        const { container } = render(<SpatialPanner size={80} />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it('never writes shadowBlur while drawing the source dot', () => {
        const shadowBlurWrites: unknown[] = [];
        const noop = vi.fn();
        const fakeContext = new Proxy(
            {},
            {
                get: (_target, key) => (key === 'shadowBlur' ? 0 : noop),
                set: (_target, key, value) => {
                    if (key === 'shadowBlur') {
                        shadowBlurWrites.push(value);
                    }
                    return true;
                },
            }
        );
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
            () => fakeContext as unknown as CanvasRenderingContext2D
        );

        render(<SpatialPanner size={120} />);

        expect(noop).toHaveBeenCalled();
        expect(shadowBlurWrites).toEqual([]);
    });

    it('sets the azimuth readout at the top-left and the distance readout at the top-right, SCREEN_INSET_PX in', () => {
        const texts: { text: string; x: number; y: number; align: string; baseline: string }[] = [];
        const ctx = {
            globalAlpha: 1,
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            fillRect: vi.fn(),
            beginPath: vi.fn(),
            arc: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            stroke: vi.fn(),
            fill: vi.fn(),
            fillText: (text: string, x: number, y: number) => {
                texts.push({ text, x, y, align: ctx.textAlign, baseline: ctx.textBaseline });
            },
        };
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
            () => ctx as unknown as CanvasRenderingContext2D
        );

        render(<SpatialPanner size={120} azimuth={0} distance={0.5} />);

        expect(texts).toContainEqual({
            text: '0°',
            x: SCREEN_INSET_PX,
            y: SCREEN_INSET_PX,
            align: 'left',
            baseline: 'top',
        });
        expect(texts).toContainEqual({
            text: '50%',
            x: 120 - SCREEN_INSET_PX,
            y: SCREEN_INSET_PX,
            align: 'right',
            baseline: 'top',
        });
        expect(texts.some((entry) => entry.text.includes('%') && entry.text.includes('°'))).toBe(false);
    });

    it('keeps a focus-visible outline inside the canvas so keyboard focus stays visible', () => {
        const { container } = render(<SpatialPanner size={80} />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toHaveClass(
            'focus-visible:outline-2',
            'focus-visible:-outline-offset-3',
            'focus-visible:outline-ring'
        );
    });
});
