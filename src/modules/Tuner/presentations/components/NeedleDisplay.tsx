import { type ReactElement, useEffect, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';

import {
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    polarToDialPoint,
    recordNeedleSample,
} from './needleHistoryModel';
import { paintNeedleCanvas } from './needlePainter';
import {
    arcPath,
    HubReadoutSvg,
    rayPath,
    resizeDialCanvas,
    type ScoringDialProps,
    sectorPath,
} from './scoringDialParts';

const USABLE_WEDGE_PATH = sectorPath(-10, 10, NEEDLE_HUB_RADIUS, NEEDLE_RIM_RADIUS);
const TIGHT_WEDGE_PATH = sectorPath(-2, 2, NEEDLE_HUB_RADIUS, NEEDLE_RIM_RADIUS);
const BOUNDARY_RAYS_PATH = [
    rayPath(-10, NEEDLE_HUB_RADIUS, NEEDLE_RIM_RADIUS),
    rayPath(10, NEEDLE_HUB_RADIUS, NEEDLE_RIM_RADIUS),
].join('');

const ALL_CENTS = Array.from({ length: 101 }, (_, index) => index - 50);
const MINOR_TICKS_PATH = ALL_CENTS.filter((cents) => cents % 5 !== 0)
    .map((cents) => rayPath(cents, NEEDLE_RIM_RADIUS - 8, NEEDLE_RIM_RADIUS - 2))
    .join('');
const MAJOR_TICKS_PATH = ALL_CENTS.filter((cents) => cents % 5 === 0)
    .map((cents) => rayPath(cents, NEEDLE_RIM_RADIUS - 14, NEEDLE_RIM_RADIUS - 2))
    .join('');

const SCALE_LABELS = [-40, -30, -20, -10, 10, 20, 30, 40].map((cents) => {
    const labelCents = Math.abs(cents) === 10 ? cents * 1.13 : cents;
    const { x, y } = polarToDialPoint(labelCents, NEEDLE_RIM_RADIUS - 27);
    const sign = cents > 0 ? '+' : '\u2212';
    return {
        key: cents,
        x: x.toFixed(1),
        y: (y + 4).toFixed(1),
        text: `${sign}${Math.abs(cents)}`,
    };
});

const TIME_RINGS = [1, 2, 3, 4].map((seconds) => {
    const radius = NEEDLE_FIELD_RADIUS - ((NEEDLE_FIELD_RADIUS - NEEDLE_HUB_RADIUS) * seconds) / 5;
    return {
        seconds,
        path: arcPath(radius),
        labelX: NEEDLE_CX - radius + 6,
        labelY: NEEDLE_CY - 9,
    };
});

function useNeedleCanvas({ cents, active, confidence }: Pick<ScoringDialProps, 'cents' | 'active' | 'confidence'>) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const historyRef = useRef<NeedleHistoryEntry[]>([]);
    const lastTimeRef = useRef(0);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const confidenceRef = useRef(confidence);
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

        resizeDialCanvas(canvas, ctx);
        const observer = new ResizeObserver(() => resizeDialCanvas(canvas, ctx));
        observer.observe(canvas);

        let rafId = 0;
        const draw = (timestamp: number): void => {
            let nowMs = timestamp;
            if (!Number.isFinite(nowMs)) {
                nowMs = performance.now();
            }
            lastTimeRef.current = nowMs;
            recordNeedleSample(historyRef.current, {
                timeMs: nowMs,
                active: activeRef.current,
                cents: centsRef.current,
                confidence: confidenceRef.current,
            });
            paintNeedleCanvas(ctx, {
                entries: historyRef.current,
                nowMs,
                cents: centsRef.current,
                active: activeRef.current,
            });
            rafId = requestAnimationFrame(draw);
        };

        rafId = requestAnimationFrame(draw);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(rafId);
        };
    }, []);

    useEffect(() => {
        const ctx = canvasRef.current?.getContext('2d');
        if (!ctx) {
            return;
        }
        paintNeedleCanvas(ctx, {
            entries: historyRef.current,
            nowMs: lastTimeRef.current,
            cents: centsRef.current,
            active: activeRef.current,
        });
    }, [themeRevision]);

    return canvasRef;
}

export const NeedleDisplay = ({
    cents,
    active,
    confidence,
    noteName,
    octave,
    frequency,
    confidenceText,
}: ScoringDialProps): ReactElement => {
    const canvasRef = useNeedleCanvas({ cents, active, confidence });

    return (
        <div className="relative h-full w-full">
            <DialBackdropSvg />
            <canvas
                ref={canvasRef}
                className="pointer-events-none absolute inset-0 h-full w-full"
                role="img"
                aria-label="Needle tuner display"
                data-testid="tuner-needle-display"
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
