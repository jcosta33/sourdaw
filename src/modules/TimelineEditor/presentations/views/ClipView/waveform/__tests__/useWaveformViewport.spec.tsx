import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useWaveformViewport } from '../useWaveformViewport';

describe('useWaveformViewport', () => {
    it('moves a view standing past the right end by no more than what was scrolled back', () => {
        const scroller = document.createElement('div');
        Object.defineProperty(scroller, 'clientWidth', { value: 400 });
        Object.defineProperty(scroller, 'scrollLeft', { writable: true, value: 0 });
        const scrollerRef = { current: scroller };
        const leftBeatRef = { current: 0 };
        const paint = vi.fn();
        const { result } = renderHook(() =>
            useWaveformViewport({
                clipId: 'clip-1',
                scrollerRef,
                leftBeatRef,
                hasContent: true,
                openingBeat: 90,
                contentStartBeat: 0,
                contentEndBeat: 100,
                beatWidth: 40,
                shiftBeats: 0,
                paint,
            })
        );
        // A marker release can leave the view past what the scroller reaches, here at beat 93.
        leftBeatRef.current = 93;

        scroller.scrollLeft = 3599;
        result.current.handleScroll();

        expect(leftBeatRef.current).toBeCloseTo(93 - 1 / 40);
    });
});
