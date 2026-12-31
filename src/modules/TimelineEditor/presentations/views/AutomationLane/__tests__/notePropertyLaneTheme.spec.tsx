import { act, render, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { useNotePropertyLaneRenderer } from '../notePropertyLane/useNotePropertyLaneRenderer';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('style');
    resetResolvedTokenCache();
});

it('repaints the mounted canvas background when the theme token changes', async () => {
    const scroll = document.createElement('div');
    Object.defineProperty(scroll, 'clientWidth', { value: 200 });
    const options = {
        scrollRef: { current: scroll },
        laneNotes: [],
        selectedNoteIds: new Set<string>(),
        beatWidth: 40,
        colorForClip: () => '#ffffff',
        getValue: () => 100,
        label: 'Velocity',
    };
    const context = document.createElement('canvas').getContext('2d');
    if (!context) {
        throw new Error('A 2d canvas context is required');
    }
    const paintedColors: Array<string | CanvasGradient | CanvasPattern> = [];
    vi.spyOn(context, 'fillRect').mockImplementation(() => {
        paintedColors.push(context.fillStyle);
    });
    const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
    vi.spyOn(proto, 'getContext').mockReturnValue(context);

    function Lane() {
        const { canvasRef, containerRef } = useNotePropertyLaneRenderer(options);
        return (
            <div ref={containerRef}>
                <canvas ref={canvasRef} />
            </div>
        );
    }

    document.documentElement.style.setProperty('--color-piano-roll-lane', '#fcfaf6');
    const { container } = render(<Lane />);
    const canvas = container.querySelector('canvas');
    expect(paintedColors).toContain('#fcfaf6');
    paintedColors.length = 0;

    await act(async () => {
        document.documentElement.style.setProperty('--color-piano-roll-lane', '#171615');
    });
    await waitFor(() => expect(paintedColors).toContain('#171615'));
    expect(container.querySelector('canvas')).toBe(canvas);
});
