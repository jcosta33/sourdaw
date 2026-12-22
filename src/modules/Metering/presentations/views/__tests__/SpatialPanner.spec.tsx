import { render } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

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

    it('keeps a focus-visible outline inside the canvas so keyboard focus stays visible', () => {
        const { container } = render(<SpatialPanner size={80} />);
        const canvas = container.querySelector('canvas');
        expect(canvas).toHaveClass(
            'focus-visible:outline-2',
            'focus-visible:-outline-offset-2',
            'focus-visible:outline-ring'
        );
    });
});
