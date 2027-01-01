import { type ReactElement, useEffect, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';

import {
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    type NeedleHistoryEntry,
    recordNeedleSample,
} from './needleHistoryModel';
import { paintNeedleCanvas } from './needlePainter';
import { arcPath, HubReadoutSvg, resizeDialCanvas, RimZonesAndRuler, type ScoringDialProps } from './scoringDialParts';

const TIME_RINGS = [1, 2, 3, 4].map((seconds) => {
    const radius = NEEDLE_FIELD_RADIUS - ((NEEDLE_FIELD_RADIUS - NEEDLE_HUB_RADIUS) * seconds) / 5;
    return {
        seconds,
        path: arcPath(radius),
        labelX: NEEDLE_CX - radius + 6,
        labelY: NEEDLE_CY - 9,
    };
});

function DialBackdropSvg(): ReactElement {
    return (
        <svg viewBox="0 0 1168 584" className="block h-full w-full" fill="none" aria-hidden="true">
            <RimZonesAndRuler />
            {TIME_RINGS.map((ring) => (
                <g key={ring.seconds}>
                    <path d={ring.path} stroke="var(--color-screen-grid)" fill="none" />
                    <text
                        x={ring.labelX}
                        y={ring.labelY}
                        fill="var(--color-text-tertiary)"
                        fontSize={11}
                        fontWeight={500}
                        className="tabular-nums"
                    >
                        {`${ring.seconds} s`}
                    </text>
                </g>
            ))}
        </svg>
    );
}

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
