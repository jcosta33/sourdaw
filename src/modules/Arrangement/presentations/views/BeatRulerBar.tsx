import { useRef, useEffect, useEffectEvent, type MouseEvent, type PointerEvent } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useStore } from '#/infra/store/useStore';
import { transportStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    defaultTransportState,
    seekPlayhead,
    setLoopRegion,
    disableLooping,
    getTimelineRulerGrid,
} from '#/modules/Transport/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { resolveToken } from '#/utils/UI/resolveToken';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { timelineViewStore, type TimelineViewState } from '../../stores/timelineViewStore';
import { registerTimelineGestureCanceler } from '../../useCases/timelineInteractions/registerTimelineGestureCanceler';
import { useThemeRevision } from '../hooks/useThemeRevision';

import { type BarNumber, isSameRulerBeat, RULER_NUMBER_INSET, type RulerFlag } from './rulerFlagLayout';
import { RulerMarkerFlags } from './RulerMarkerFlags';
import { RulerPlayhead } from './RulerPlayhead';
import { getRulerFont } from './rulerText';
import { TimelineChromeSurface } from './TimelineChromeSurface';
import { getNumberedBars, useRulerMarkerFlags } from './useRulerMarkerFlags';

export const BEAT_RULER_HEIGHT = 22;
const EMPTY_METER_MAP = { changes: [] };
const LOOP_LINE_TOP = 3;
const LOOP_LINE_HEIGHT = 2;
// Half a pixel above the 8px the box model would give, where the canvas sets this face half a pixel low.
const NUMBER_TOP = 7.5;
const NUMBER_LINE_HEIGHT = 13;

/** How far a taller ruler moves what stands in the middle of the usual one. */
const getMiddleDrop = (height: number): number => (height - BEAT_RULER_HEIGHT) / 2;

type RulerInk = {
    ground: string;
    barLine: string;
    label: string;
    name: string;
    loop: string;
    loopOff: string;
};

const readRulerInk = (): RulerInk => ({
    ground: resolveToken('--color-timeline-header-slot', UNSTYLED_TOKEN_COLOR),
    barLine: resolveToken('--color-timeline-ruler-bar', UNSTYLED_TOKEN_COLOR),
    label: resolveToken('--color-text-tertiary', UNSTYLED_TOKEN_COLOR),
    name: resolveToken('--color-text-secondary', UNSTYLED_TOKEN_COLOR),
    loop: resolveToken('--color-timeline-loop', UNSTYLED_TOKEN_COLOR),
    loopOff: resolveToken('--color-timeline-loop-off', UNSTYLED_TOKEN_COLOR),
});

/** False while the stylesheet is still loading, so the fallback colour is never kept. */
const isStyled = (ink: RulerInk): boolean => !Object.values(ink).includes(UNSTYLED_TOKEN_COLOR);

type NumberedBarsDrawing = {
    grid: ReturnType<typeof getTimelineRulerGrid>;
    viewportStartBeat: number;
    pixelsPerBeat: number;
    ink: RulerInk;
    flags: readonly RulerFlag[];
    barNumbers: readonly BarNumber[];
    height: number;
    dpr: number;
};

/**
 * A full-height line and a number at each numbered bar, and the marker names, each where the flag
 * layout put it. Names are drawn here to share the numbers' baseline.
 */
function drawNumberedBars(
    ctx: CanvasRenderingContext2D,
    { grid, viewportStartBeat, pixelsPerBeat, ink, flags, barNumbers, height, dpr }: NumberedBarsDrawing
): void {
    ctx.font = getRulerFont('number');
    // The baseline that sets the face as CSS would in a 13px line starting at NUMBER_TOP.
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = ctx.measureText('0');
    const baseline = getMiddleDrop(height) + NUMBER_TOP + (NUMBER_LINE_HEIGHT - (ascent + descent)) / 2 + ascent;

    for (const { bar, startBeat } of getNumberedBars(grid, pixelsPerBeat)) {
        const barX = (startBeat - viewportStartBeat) * pixelsPerBeat;
        const placed = barNumbers.find((candidate) => isSameRulerBeat(candidate.startBeat, startBeat));
        // A bar past the laid out span has no flag to make way for.
        const numberX = placed ? placed.x : barX + RULER_NUMBER_INSET;
        ctx.fillStyle = ink.barLine;
        // On a whole device pixel, where the grid rules the same bar below.
        ctx.fillRect(Math.round(barX * dpr) / dpr, 0, 1, height);
        if (numberX !== null) {
            ctx.fillStyle = ink.label;
            ctx.fillText(String(bar), numberX, baseline);
        }
    }

    ctx.font = getRulerFont('name');
    ctx.fillStyle = ink.name;
    for (const { name, nameSpan } of flags) {
        if (nameSpan) {
            ctx.fillText(name, nameSpan.x, baseline);
        }
    }
}

type BeatRulerBarProps = {
    height?: number;
    /** For a ruler with no timeline lanes under it, which would otherwise show no playhead. */
    showsPlayhead?: boolean;
};

export const BeatRulerBar = ({
    height = BEAT_RULER_HEIGHT,
    showsPlayhead = false,
}: BeatRulerBarProps): React.ReactElement => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const loopDragRef = useRef<{ startBeat: number } | null>(null);
    /** Ephemeral loop preview during shift+drag — avoids flooding transportStore with 60Hz writes. */
    const loopPreviewRef = useRef<{ start: number; end: number } | null>(null);
    /** Active scrub drag (R-B6): normal drag scrubs the playhead without setting a loop. */
    const scrubDragRef = useRef<boolean>(false);
    /**
     * §182.1 — per-canvas cache of last-seen dimensions, so a redraw
     * doesn't reset the canvas backing store + DPR scale when nothing changed.
     */
    const canvasCacheRef = useRef<{ cssWidth: number; cssHeight: number; dpr: number } | null>(null);
    const themeRevision = useThemeRevision();
    const fontRevision = useFontRevision();
    /** The token colours of one theme, so a scrolling ruler does not rebuild them every frame. */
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
    const markerFlags = useRulerMarkerFlags({
        surfaceRef: containerRef,
        pixelsPerBeat,
        scrollX,
        meter: {
            changes: meterMap.changes,
            defaultNumerator: transport.timeSignatureNumerator,
            defaultDenominator: transport.timeSignatureDenominator,
        },
    });
    const { longPress } = markerFlags;
    /** A pen press that may still become a long press seeks only once it turns out not to be one. */
    const heldSeekRef = useRef<number | null>(null);

    // Draw the ruler via canvas. The playhead is not drawn on it, so playback alone repaints nothing.
    const drawRuler = (canvas: HTMLCanvasElement) => {
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.offsetWidth;
        const h = height;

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
        ctx.fillStyle = ink.ground;
        ctx.fillRect(0, 0, w, h);

        // Loop region — during drag, use ephemeral preview ref to avoid flooding transportStore
        const effectiveLoopStart = loopPreviewRef.current?.start ?? loopStart;
        const effectiveLoopEnd = loopPreviewRef.current?.end ?? loopEnd;
        const effectiveIsLooping = isLooping || loopPreviewRef.current !== null;
        // The line lies under the bar lines, and stays in its off colour while the loop is off.
        if (effectiveLoopEnd > effectiveLoopStart) {
            const lx = effectiveLoopStart * pixelsPerBeat - scrollX;
            const lw = (effectiveLoopEnd - effectiveLoopStart) * pixelsPerBeat;
            ctx.fillStyle = effectiveIsLooping ? ink.loop : ink.loopOff;
            ctx.fillRect(lx, LOOP_LINE_TOP, lw, LOOP_LINE_HEIGHT);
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
        const { flags, barNumbers } = markerFlags;
        drawNumberedBars(ctx, {
            grid,
            viewportStartBeat,
            pixelsPerBeat,
            ink,
            flags,
            barNumbers,
            height: h,
            dpr,
        });
    };

    const setCanvas = (el: HTMLCanvasElement | null) => {
        canvasRef.current = el;
        if (el) {
            drawRuler(el);
        }
    };

    const repaint = useEffectEvent(() => {
        if (canvasRef.current) {
            drawRuler(canvasRef.current);
        }
    });

    // Neither a theme change nor a late font renders anything new, so either one repaints here.
    useEffect(() => {
        repaint();
    }, [themeRevision, fontRevision]);

    // Redraw on discrete state change
    if (canvasRef.current) {
        drawRuler(canvasRef.current);
    }

    const getBeat = (clientX: number): number => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) {
            return 0;
        }
        const x = clientX - rect.left;
        return x / pixelsPerBeat + scrollX / pixelsPerBeat;
    };

    const releaseHeldSeek = () => {
        if (heldSeekRef.current !== null) {
            void seekPlayhead(heldSeekRef.current);
            heldSeekRef.current = null;
        }
    };

    const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
        longPress.start(event, ({ clientX, clientY }) => {
            cancelActiveGesture();
            markerFlags.setMenu({ kind: 'add', x: clientX, y: clientY, beat: getBeat(clientX) });
        });
    };

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        event.preventDefault();
        if (markerFlags.drag.isDragging()) {
            return;
        }
        longPress.settle();
        cancelActiveGesture();
        markerFlags.setMenu({ kind: 'add', x: event.clientX, y: event.clientY, beat: getBeat(event.clientX) });
    };

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
        if (longPress.swallowEmulatedPress(event)) {
            return;
        }
        // Ctrl+left on macOS is a secondary click: the context menu that follows is all it asks for.
        if (event.button !== 0 || (event.ctrlKey && isMacPlatform())) {
            return;
        }
        const beat = getBeat(event.clientX);

        // Always seek playhead on click
        if (longPress.isWaiting()) {
            heldSeekRef.current = beat;
        } else {
            void seekPlayhead(beat);
        }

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
        if (longPress.isWaiting() || longPress.hasFired()) {
            return;
        }
        releaseHeldSeek();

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
                drawRuler(canvasRef.current);
            }
        }
    };

    /** Ends the press and writes what it drew; a pointer leaving the ruler ends it too. */
    const finishPress = () => {
        releaseHeldSeek();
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

    const handleMouseUp = (event: MouseEvent<HTMLDivElement>) => {
        if (event.button === 0) {
            finishPress();
        }
    };

    // ── Gesture cancellation (Escape / window blur / visibility change) ──
    // The loop drag only ever previews through loopPreviewRef and commits at
    // mouse-up, so cancelling discards the preview — the store was never
    // written, there is nothing to restore, and no history entry exists.
    const cancelActiveGesture = (): boolean => {
        // A seek still waiting on its press goes too, but alone it is no drag for Escape to claim.
        heldSeekRef.current = null;
        const hadGesture = loopDragRef.current !== null || loopPreviewRef.current !== null || scrubDragRef.current;
        if (!hadGesture) {
            return false;
        }
        loopDragRef.current = null;
        loopPreviewRef.current = null;
        scrubDragRef.current = false;
        if (canvasRef.current) {
            drawRuler(canvasRef.current);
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
            tone="slot"
            className="cursor-col-resize select-none [-webkit-touch-callout:none]"
            style={{ height }}
            onPointerDown={handlePointerDown}
            // A cancelled pointer's press never became a click, so its seek goes with it.
            onPointerCancel={() => {
                heldSeekRef.current = null;
            }}
            onContextMenu={handleContextMenu}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={finishPress}
            onDoubleClick={() => {
                if (!longPress.hasFired()) {
                    disableLooping();
                }
            }}
            title="Click to seek · Drag to scrub · Shift+drag to set loop region · Double-click to disable loop"
            aria-label="Beat ruler"
        >
            <canvas ref={setCanvas} className="block w-full" style={{ height }} />
            {showsPlayhead ? (
                <RulerPlayhead
                    height={height}
                    pixelsPerBeat={pixelsPerBeat}
                    scrollX={scrollX}
                    isPlaying={transport.isPlaying}
                    restingBeat={transport.playheadPosition}
                />
            ) : null}
            <RulerMarkerFlags
                top={getMiddleDrop(height)}
                model={markerFlags}
                surfaceRef={containerRef}
                pixelsPerBeat={pixelsPerBeat}
                scrollX={scrollX}
                transport={transport}
                meterMap={meterMap}
                onPressTakenByMenu={cancelActiveGesture}
            />
        </TimelineChromeSurface>
    );
};
