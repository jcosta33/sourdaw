import { type ReactElement, useEffect, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';

import {
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_HUB_RADIUS,
    type NeedleHistoryEntry,
    recordNeedleSample,
} from './needleHistoryModel';
import {
    arcPath,
    HubReadoutSvg,
    rayPath,
    resizeDialCanvas,
    type ScoringDialProps,
    sectorPath,
} from './scoringDialParts';
import {
    advanceStrobePhase,
    paintStrobeCanvas,
    STROBE_AXIS_RADIUS,
    STROBE_DEFAULT_PHASE,
    STROBE_INSIDE_RADIUS,
} from './strobePainter';

const USABLE_WEDGE_PATH = sectorPath(-10, 10, NEEDLE_HUB_RADIUS, STROBE_INSIDE_RADIUS);
const TIGHT_WEDGE_PATH = sectorPath(-2, 2, NEEDLE_HUB_RADIUS, STROBE_INSIDE_RADIUS);
const BOUNDARY_RAYS_PATH = [
    rayPath(-10, NEEDLE_HUB_RADIUS, STROBE_INSIDE_RADIUS),
    rayPath(10, NEEDLE_HUB_RADIUS, STROBE_INSIDE_RADIUS),
].join('');
const AXIS_ARC_PATH = arcPath(STROBE_AXIS_RADIUS);

const TIME_RINGS = [1, 2, 3, 4].map((seconds) => {
    const radius = STROBE_INSIDE_RADIUS - ((STROBE_INSIDE_RADIUS - NEEDLE_HUB_RADIUS) * seconds) / 5;
    return {
        seconds,
        path: arcPath(radius),
    };
});

function StrobeBackdropSvg(): ReactElement {
    return (
        <svg viewBox="0 0 1168 584" className="block h-full w-full" fill="none" aria-hidden="true">
            <path d={USABLE_WEDGE_PATH} fill="var(--color-scoring-usable)" />
            <path d={TIGHT_WEDGE_PATH} fill="var(--color-scoring-tight)" />
            <path d={BOUNDARY_RAYS_PATH} stroke="var(--color-screen-grid-strong)" />
            {TIME_RINGS.map((ring) => (
                <path key={ring.seconds} d={ring.path} stroke="var(--color-screen-grid)" fill="none" />
            ))}
            <text
                x={NEEDLE_CX - (STROBE_INSIDE_RADIUS - 2)}
                y={NEEDLE_CY - 9}
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
            >
                Flat
            </text>
            <text
                x={NEEDLE_CX + (STROBE_INSIDE_RADIUS - 2)}
                y={NEEDLE_CY - 9}
                textAnchor="end"
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
            >
                Sharp
            </text>
            <path d={AXIS_ARC_PATH} stroke="var(--color-screen-grid-strong)" fill="none" />
        </svg>
    );
}

function subscribeReducedMotion(onChange: (matches: boolean) => void): () => void {
    if (typeof window.matchMedia !== 'function') {
        onChange(false);
        return () => {};
    }
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    onChange(mediaQuery.matches);
    const handleChange = (event: MediaQueryListEvent): void => {
        onChange(event.matches);
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => {
        mediaQuery.removeEventListener('change', handleChange);
    };
}

function useStrobeCanvas({ cents, active, confidence }: Pick<ScoringDialProps, 'cents' | 'active' | 'confidence'>) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const phaseRef = useRef(STROBE_DEFAULT_PHASE);
    const historyRef = useRef<NeedleHistoryEntry[]>([]);
    const lastTimeRef = useRef<number | null>(null);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const confidenceRef = useRef(confidence);
    const reducedMotionRef = useRef(false);
    const themeRevision = useThemeRevision();

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
        confidenceRef.current = confidence;
    }, [cents, active, confidence]);

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) {
            return undefined;
        }

        const unsubscribeMotion = subscribeReducedMotion((matches) => {
            reducedMotionRef.current = matches;
        });
        resizeDialCanvas(canvas, ctx);
        const observer = new ResizeObserver(() => resizeDialCanvas(canvas, ctx));
        observer.observe(canvas);

        let rafId = 0;
        const draw = (timestamp: number): void => {
            let nowMs = timestamp;
            if (!Number.isFinite(nowMs)) {
                nowMs = performance.now();
            }
            let dtMs = 0;
            if (lastTimeRef.current !== null) {
                dtMs = Math.max(0, nowMs - lastTimeRef.current);
            }
            lastTimeRef.current = nowMs;

            phaseRef.current = advanceStrobePhase(phaseRef.current, {
                cents: centsRef.current,
                active: activeRef.current,
                dtMs,
                reducedMotion: reducedMotionRef.current,
            });
            recordNeedleSample(historyRef.current, {
                timeMs: nowMs,
                active: activeRef.current,
                cents: centsRef.current,
                confidence: confidenceRef.current,
            });
            paintStrobeCanvas(ctx, {
                entries: historyRef.current,
                nowMs,
                cents: centsRef.current,
                active: activeRef.current,
                phase: phaseRef.current,
            });
            rafId = requestAnimationFrame(draw);
        };

        rafId = requestAnimationFrame(draw);
        return () => {
            unsubscribeMotion();
            observer.disconnect();
            cancelAnimationFrame(rafId);
        };
    }, []);

    useEffect(() => {
        const ctx = canvasRef.current?.getContext('2d');
        if (!ctx) {
            return;
        }
        paintStrobeCanvas(ctx, {
            entries: historyRef.current,
            nowMs: lastTimeRef.current ?? 0,
            cents: centsRef.current,
            active: activeRef.current,
            phase: phaseRef.current,
        });
    }, [themeRevision]);

    return canvasRef;
}

export const StrobeDisplay = ({
    cents,
    active,
    confidence,
    noteName,
    octave,
    frequency,
    confidenceText,
}: ScoringDialProps): ReactElement => {
    const canvasRef = useStrobeCanvas({ cents, active, confidence });

    return (
        <div className="relative h-full w-full">
            <StrobeBackdropSvg />
            <canvas
                ref={canvasRef}
                className="pointer-events-none absolute inset-0 h-full w-full"
                role="img"
                aria-label="Strobe tuner display"
                data-testid="tuner-strobe-display"
            />
            <HubReadoutSvg
                cents={cents}
                active={active}
                noteName={noteName}
                octave={octave}
                frequency={frequency}
                confidenceText={confidenceText}
            />
        </div>
    );
};
