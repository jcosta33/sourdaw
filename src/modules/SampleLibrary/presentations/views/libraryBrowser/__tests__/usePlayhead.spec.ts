import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePlayhead } from '../usePlayhead';

let frames: FrameRequestCallback[] = [];

function runFrames(count: number): void {
    for (let index = 0; index < count; index += 1) {
        const due = frames;
        frames = [];
        act(() => {
            for (const frame of due) {
                frame(0);
            }
        });
    }
}

describe('usePlayhead', () => {
    beforeEach(() => {
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
        vi.stubGlobal('cancelAnimationFrame', () => {
            frames = [];
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('stops rendering while the position stands still, as it does waiting for a bar', () => {
        let renders = 0;
        const readSeconds = vi.fn(() => 0);
        renderHook(() => {
            renders += 1;
            return usePlayhead('loop', readSeconds);
        });
        runFrames(5);
        const settled = renders;

        runFrames(20);

        expect(readSeconds).toHaveBeenCalledTimes(25);
        expect(renders).toBe(settled);
    });

    it('follows the position while it moves', () => {
        let seconds = 0.25;
        const readSeconds = () => seconds;
        const { result } = renderHook(() => usePlayhead('loop', readSeconds));
        runFrames(1);
        expect(result.current).toBe(0.25);

        seconds = 0.5;
        runFrames(1);

        expect(result.current).toBe(0.5);
    });
});
