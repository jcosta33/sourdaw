import { useRef, useEffect, type MouseEvent } from 'react';

import { useStore } from '#/infra/store/useStore';
import { transportStore, playheadPositionRef, timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    defaultTransportState,
    seekPlayhead,
    setLoopRegion,
    disableLooping,
    getTimelineRulerGrid,
} from '#/modules/Transport/useCases';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { resolveToken } from '#/utils/UI/resolveToken';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { timelineViewStore, type TimelineViewState } from '../../stores/timelineViewStore';
import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';
import { useThemeRevision } from '../hooks/useThemeRevision';
import { isStrongBarLine } from '../renderers/timelineGrid';

import { TimelineChromeSurface } from './TimelineChromeSurface';

export const BEAT_RULER_HEIGHT = 18;
const EMPTY_METER_MAP = { changes: [] };

type RulerInk = {
    top: string;
    bottom: string;
    barLine: string;
    beatLine: string;
    strongLabel: string;
    label: string;
    lit: string;
    seam: string;
};

const readRulerInk = (): RulerInk => ({
    top: resolveToken('--surface-base', UNSTYLED_TOKEN_COLOR),
    bottom: resolveToken('--color-bg-recess', UNSTYLED_TOKEN_COLOR),
    barLine: resolveToken('--color-timeline-grid-bar', UNSTYLED_TOKEN_COLOR),
    beatLine: resolveToken('--color-timeline-grid-beat', UNSTYLED_TOKEN_COLOR),
    strongLabel: resolveToken('--color-text-secondary', UNSTYLED_TOKEN_COLOR),
    label: resolveToken('--color-text-tertiary', UNSTYLED_TOKEN_COLOR),
    lit: resolveToken('--color-lit', UNSTYLED_TOKEN_COLOR),
    seam: resolveToken('--color-border-soft', UNSTYLED_TOKEN_COLOR),
});

/** False while the stylesheet is still loading, so the fallback colour is never kept. */
const isStyled = (ink: RulerInk): boolean => !Object.values(ink).includes(UNSTYLED_TOKEN_COLOR);

function drawLine(ctx: CanvasRenderingContext2D, x: number, fromY: number, toY: number, color: string): void {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, fromY);
    ctx.lineTo(x, toY);
    ctx.stroke();
}

function drawTimelineGrid(
    ctx: CanvasRenderingContext2D,
    grid: ReturnType<typeof getTimelineRulerGrid>,
    viewportStartBeat: number,
    pixelsPerBeat: number,
    ink: RulerInk
): void {
    const h = BEAT_RULER_HEIGHT;
    ctx.font = '400 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
    for (const piece of grid) {
        const bar = piece.bar - 1;
        const barX = (piece.startBeat - viewportStartBeat) * pixelsPerBeat;
        const barPixels = piece.nominalBeats * pixelsPerBeat;
        const labelEvery = barPixels < 40 ? Math.ceil(40 / barPixels) : 1;
        drawLine(ctx, barX, 0, h, isStrongBarLine(bar, barPixels) ? ink.barLine : ink.beatLine);
        if (bar % labelEvery === 0 && bar >= 0) {
            ctx.fillStyle = bar % 4 === 0 ? ink.strongLabel : ink.label;
            ctx.fillText(String(piece.bar), barX + 3, 11);
        }
        if (barPixels <= 25) {
            continue;
        }
        for (const tick of piece.ticks) {
            const beatX = (tick.beat - viewportStartBeat) * pixelsPerBeat;
            const isHalf = tick.index === Math.floor(piece.numerator / 2);
            const tickH = isHalf ? 7 : 4;
            drawLine(ctx, beatX, h - tickH, h, isHalf ? ink.barLine : ink.beatLine);
        }
    }
}

export const BeatRulerBar = (): React.ReactElement => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const loopDragRef = useRef<{ startBeat: number } | null>(null);
    /** Ephemeral loop preview during shift+drag — avoids flooding transportStore with 60Hz writes. */
    const loopPreviewRef = useRef<{ start: number; end: number } | null>(null);
    /** Active scrub drag (R-B6): normal drag scrubs the playhead without setting a loop. */
    const scrubDragRef = useRef<boolean>(false);
    /**
     * §182.1 — per-canvas cache of last-seen dimensions, so the rAF draw loop
     * doesn't reset the canvas backing store + DPR scale when nothing changed.
     */
    const canvasCacheRef = useRef<{ cssWidth: number; cssHeight: number; dpr: number } | null>(null);
    /** The background gradient and the two token colours it was built from. */
    const gradientCacheRef = useRef<{ top: string; bottom: string; gradient: CanvasGradient } | null>(null);
    const themeRevision = useThemeRevision();
    /** The token colours of one theme, so a playing ruler does not rebuild them every frame. */
    const inkCacheRef = useRef<{ themeRevision: number; ink: RulerInk } | null>(null);

    const defaultTimelineView: TimelineViewState = {
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 12,
        autoScrollEnabled: true,
    };
    const defaultTransport = defaultTransportState;
    const viewState = useStore(timelineViewStore, defaultTimelineView);
    const transport = useStore(transportStore, defaultTransport);
    const meterMap = useStore(timeSignatureMapStore, EMPTY_METER_MAP);

    const pixelsPerBeat = viewState.pixelsPerBeat;
    const scrollX = viewState.scrollX;
    const loopStart = transport.loopStart;
    const loopEnd = transport.loopEnd;
    const isLooping = transport.isLooping;
    const isPlaying = transport.isPlaying;

    // Draw the ruler via canvas
    const drawRuler = (canvas: HTMLCanvasElement, playhead: number = playheadPositionRef.current) => {
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.offsetWidth;
        const h = BEAT_RULER_HEIGHT;

        // §182.1 — only resize the backing store and recompute the DPR scale
        // when the dimensions actually change. Per-frame this is a cache hit.
        const cache = canvasCacheRef.current;
        if (!cache || cache.cssWidth !== w || cache.cssHeight !== h || cache.dpr !== dpr) {
            canvas.width = w * dpr;
            canvas.height = h * dpr;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            canvasCacheRef.current = { cssWidth: w, cssHeight: h, dpr };
        }

        const cachedInk = inkCacheRef.current;
        let ink: RulerInk;
        if (cachedInk && cachedInk.themeRevision === themeRevision) {
            ink = cachedInk.ink;
        } else {
            ink = readRulerInk();
            inkCacheRef.current = isStyled(ink) ? { themeRevision, ink } : null;
        }
        let background = gradientCacheRef.current;
        if (!background || background.top !== ink.top || background.bottom !== ink.bottom) {
            const gradient = ctx.createLinearGradient(0, 0, 0, h);
            gradient.addColorStop(0, ink.top);
            gradient.addColorStop(1, ink.bottom);
            background = { top: ink.top, bottom: ink.bottom, gradient };
            gradientCacheRef.current = background;
        }

        ctx.fillStyle = background.gradient;
        ctx.fillRect(0, 0, w, h);

        // Loop region — during drag, use ephemeral preview ref to avoid flooding transportStore
        const effectiveLoopStart = loopPreviewRef.current?.start ?? loopStart;
        const effectiveLoopEnd = loopPreviewRef.current?.end ?? loopEnd;
        const effectiveIsLooping = isLooping || loopPreviewRef.current !== null;
        if (effectiveIsLooping && effectiveLoopEnd > effectiveLoopStart) {
            const lx = effectiveLoopStart * pixelsPerBeat - scrollX;
            const lw = (effectiveLoopEnd - effectiveLoopStart) * pixelsPerBeat;
            ctx.fillStyle = ink.lit;
            ctx.fillRect(lx, 0, lw, 2);
            ctx.fillRect(lx, 0, 2, h);
            ctx.fillRect(lx + lw - 2, 0, 2, h);
        }

        // The subscribed map also repaints this grid while playback is stopped.
        const viewportStartBeat = scrollX / pixelsPerBeat;
        const grid = getTimelineRulerGrid({
            changes: meterMap.changes,
            fromBeat: viewportStartBeat,
            toBeat: viewportStartBeat + w / pixelsPerBeat,
            defaultNumerator: transport.timeSignatureNumerator,
            defaultDenominator: transport.timeSignatureDenominator,
        });
        drawTimelineGrid(ctx, grid, viewportStartBeat, pixelsPerBeat, ink);

        // Playhead marker — clean triangular indicator
        const phX = (playhead - viewportStartBeat) * pixelsPerBeat;
        if (phX >= 0 && phX <= w) {
            ctx.fillStyle = ink.lit;
            ctx.beginPath();
            ctx.moveTo(phX - 4, 0);
            ctx.lineTo(phX + 4, 0);
            ctx.lineTo(phX, 7);
            ctx.closePath();
            ctx.fill();
            drawLine(ctx, phX, 7, h, ink.lit);
        }

        // Bottom border — crisp separator
        ctx.strokeStyle = ink.seam;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, h - 0.5);
        ctx.lineTo(w, h - 0.5);
        ctx.stroke();
    };

    // Continuous playhead redraw via rAF — reads from the non-reactive ref
    useEffect(() => {
        if (!isPlaying) {
            return undefined;
        }
        const id = crypto.randomUUID();
        const loop = () => {
            if (canvasRef.current) {
                drawRuler(canvasRef.current, playheadPositionRef.current);
            }
        };
        animationScheduler.register(`beat-ruler-${id}`, loop);
        return () => animationScheduler.unregister(`beat-ruler-${id}`);
    }, [isPlaying, drawRuler]);

    const setCanvas = (el: HTMLCanvasElement | null) => {
        canvasRef.current = el;
        if (el) {
            drawRuler(el);
        }
    };

    // A stopped ruler has no frame loop, so a theme change repaints it here.
    useEffect(() => {
        if (canvasRef.current) {
            drawRuler(canvasRef.current);
        }
    }, [themeRevision]);

    // Redraw on discrete state change (non-playhead)
    if (canvasRef.current) {
        drawRuler(canvasRef.current, playheadPositionRef.current);
    }

    const getBeat = (clientX: number): number => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) {
            return 0;
        }
        const x = clientX - rect.left;
        return x / pixelsPerBeat + scrollX / pixelsPerBeat;
    };

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        const beat = getBeat(event.clientX);

        // Always seek playhead on click
        void seekPlayhead(beat);

        if (event.shiftKey) {
            // Shift+drag: set/extend loop region (R-B5 predecessor behavior)
            loopDragRef.current = { startBeat: beat };
        } else {
            // Normal drag: scrub (R-B6) — playhead follows the cursor
            scrubDragRef.current = true;
        }
    };

    const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
        // Only process if mouse button is held
        if (event.buttons !== 1) {
            loopDragRef.current = null;
            loopPreviewRef.current = null;
            scrubDragRef.current = false;
            return;
        }

        const beat = getBeat(event.clientX);

        if (scrubDragRef.current) {
            // R-B6: scrub — continuously seek the playhead to follow the cursor
            void seekPlayhead(Math.max(0, beat));
            return;
        }

        if (!loopDragRef.current) {
            return;
        }

        const start = loopDragRef.current.startBeat;
        const lo = Math.min(start, beat);
        const hi = Math.max(start, beat);

        // Require at least a 0.25 beat drag to establish a loop region.
        // Update only the ephemeral preview ref and redraw directly — avoids
        // flooding transportStore (and all its React subscribers) at 60 Hz.
        if (hi - lo >= 0.25) {
            loopPreviewRef.current = { start: Math.floor(lo), end: Math.ceil(hi) };
            if (canvasRef.current) {
                drawRuler(canvasRef.current, playheadPositionRef.current);
            }
        }
    };

    const handleMouseUp = () => {
        scrubDragRef.current = false;
        if (loopDragRef.current) {
            loopDragRef.current = null;
            // Commit the final loop region to the store exactly once on mouseup.
            if (loopPreviewRef.current) {
                setLoopRegion(loopPreviewRef.current.start, loopPreviewRef.current.end);
                loopPreviewRef.current = null;
            }
        }
    };

    // ── Gesture cancellation (Escape / window blur / visibility change) ──
    // The loop drag only ever previews through loopPreviewRef and commits at
    // mouse-up, so cancelling discards the preview — the store was never
    // written, there is nothing to restore, and no history entry exists.
    const cancelActiveGesture = (): boolean => {
        const hadGesture = loopDragRef.current !== null || loopPreviewRef.current !== null || scrubDragRef.current;
        if (!hadGesture) {
            return false;
        }
        loopDragRef.current = null;
        loopPreviewRef.current = null;
        scrubDragRef.current = false;
        if (canvasRef.current) {
            drawRuler(canvasRef.current, playheadPositionRef.current);
        }
        return true;
    };

    const cancelGestureRef = useRef<() => boolean>(() => false);
    useEffect(() => {
        cancelGestureRef.current = cancelActiveGesture;
    });

    useEffect(() => {
        const cancel = (): boolean => cancelGestureRef.current();
        const unregister = registerTimelineGestureCanceler(cancel);
        const handleBlur = (): void => {
            cancel();
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                cancel();
            }
        };
        window.addEventListener('blur', handleBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            unregister();
            window.removeEventListener('blur', handleBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return (
        <TimelineChromeSurface
            ref={containerRef}
            className="cursor-col-resize select-none"
            style={{ height: BEAT_RULER_HEIGHT }}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
            onDoubleClick={() => {
                disableLooping();
            }}
            title="Click to seek · Drag to scrub · Shift+drag to set loop region · Double-click to disable loop"
            aria-label="Beat ruler"
        >
            <canvas ref={setCanvas} className="block w-full" style={{ height: BEAT_RULER_HEIGHT }} />
        </TimelineChromeSurface>
    );
};
