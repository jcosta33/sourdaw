import { type ReactElement, useEffect, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { playheadPositionRef } from '#/modules/Transport/stores';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { paintPlayhead } from '../renderers/playheadShape';
import { readTimelinePalette } from '../renderers/timelinePalette';

type RulerPlayheadProps = {
    height: number;
    pixelsPerBeat: number;
    scrollX: number;
    isPlaying: boolean;
    /** Where the stopped transport stands, so that a seek repaints. */
    restingBeat: number;
};

/** The arrangement's playhead on a canvas of its own, so that playback repaints nothing under it. */
export const RulerPlayhead = ({ height, pixelsPerBeat, scrollX, isPlaying }: RulerPlayheadProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    // A theme change renders again, and the paint after it reads the new colours.
    useThemeRevision();

    const paint = (): void => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        const width = canvas.offsetWidth;
        if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
            canvas.width = width * dpr;
            canvas.height = height * dpr;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const palette = readTimelinePalette();
        const colours = { line: palette.playhead.css, glow: palette.playheadGlow.css };
        const left = Math.round((playheadPositionRef.current * pixelsPerBeat - scrollX) * dpr);
        paintPlayhead(ctx, colours, { left, height, dpr });
    };

    useEffect(() => {
        paint();
        if (!isPlaying) {
            return undefined;
        }
        const id = `ruler-playhead-${crypto.randomUUID()}`;
        animationScheduler.register(id, paint);
        return () => animationScheduler.unregister(id);
    });

    return (
        <canvas
            ref={canvasRef}
            aria-hidden
            className="pointer-events-none absolute inset-0 w-full"
            style={{ height }}
        />
    );
};
