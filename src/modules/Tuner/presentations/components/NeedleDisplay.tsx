import { type ReactElement, useEffect, useRef } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';

import {
    classifyNeedleZone,
    computeTargetHz,
    DIAL_HEIGHT,
    DIAL_WIDTH,
    formatSignedCents,
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    type NeedleZone,
    polarToDialPoint,
    recordNeedleSample,
} from './needleHistoryModel';
import { paintNeedleCanvas } from './needlePainter';

type NeedleDisplayProps = {
    cents: number;
    active: boolean;
    confidence: number;
    noteName: string;
    octave: number;
    frequency: number;
    confidenceText: string;
};

const ZONE_FILL_VARS: Record<NeedleZone, string> = {
    tight: 'var(--color-device-scoring)',
    usable: 'var(--color-part-amber)',
    far: 'var(--color-part-red)',
};

function pointString(cents: number, radius: number): string {
    const { x, y } = polarToDialPoint(cents, radius);
    return `${x.toFixed(2)} ${y.toFixed(2)}`;
}

function rayPath(cents: number, r0: number, r1: number): string {
    return `M${pointString(cents, r0)}L${pointString(cents, r1)}`;
}

function sectorPath(c0: number, c1: number, r0: number, r1: number): string {
    return (
        `M${pointString(c0, r0)}L${pointString(c0, r1)}` +
        `A${r1} ${r1} 0 0 1 ${pointString(c1, r1)}` +
        `L${pointString(c1, r0)}` +
        `A${r0} ${r0} 0 0 0 ${pointString(c0, r0)}Z`
    );
}

function arcPath(radius: number): string {
    return `M${NEEDLE_CX - radius} ${NEEDLE_CY}A${radius} ${radius} 0 0 1 ${NEEDLE_CX + radius} ${NEEDLE_CY}`;
}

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

const HUB_FILL_PATH = `${arcPath(NEEDLE_HUB_RADIUS)}Z`;
const HUB_STROKE_PATH = arcPath(NEEDLE_HUB_RADIUS);

function DialBackdropSvg(): ReactElement {
    return (
        <svg viewBox="0 0 1168 584" className="block h-full w-full" fill="none" aria-hidden="true">
            <path d={USABLE_WEDGE_PATH} fill="var(--color-scoring-usable)" />
            <path d={TIGHT_WEDGE_PATH} fill="var(--color-scoring-tight)" />
            <path d={BOUNDARY_RAYS_PATH} stroke="var(--color-screen-grid-strong)" />
            <path d={MINOR_TICKS_PATH} stroke="var(--color-scoring-tick)" />
            <path d={MAJOR_TICKS_PATH} stroke="var(--color-text-tertiary)" />
            {SCALE_LABELS.map((entry) => (
                <text
                    key={entry.key}
                    x={entry.x}
                    y={entry.y}
                    textAnchor="middle"
                    fill="var(--color-text-tertiary)"
                    fontSize={11}
                    fontWeight={500}
                    className="tabular-nums"
                >
                    {entry.text}
                </text>
            ))}
            <text
                x={NEEDLE_CX - 557}
                y={NEEDLE_CY - 45}
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
            >
                Flat
            </text>
            <text
                x={NEEDLE_CX + 557}
                y={NEEDLE_CY - 45}
                textAnchor="end"
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
            >
                Sharp
            </text>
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

function ActiveHubReadout({
    cents,
    noteName,
    octave,
    frequency,
    confidenceText,
}: Pick<NeedleDisplayProps, 'cents' | 'noteName' | 'octave' | 'frequency' | 'confidenceText'>): ReactElement {
    const zoneColor = ZONE_FILL_VARS[classifyNeedleZone(cents)];
    const targetHz = computeTargetHz(frequency, cents);

    return (
        <>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 88}
                textAnchor="middle"
                fill="var(--color-text-primary)"
                fontSize={92}
                fontWeight={300}
                className="tabular-nums"
            >
                {noteName}
                <tspan dx={3} fill="var(--color-text-secondary)" fontSize={30} fontWeight={300}>
                    {octave}
                </tspan>
            </text>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 54}
                textAnchor="middle"
                fill={zoneColor}
                fontSize={22}
                fontWeight={300}
                className="tabular-nums"
            >
                {`${formatSignedCents(cents)} ct`}
            </text>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 32}
                textAnchor="middle"
                fill="var(--color-text-primary)"
                fontSize={12}
                fontWeight={500}
                className="tabular-nums"
            >
                {`${frequency.toFixed(1)} Hz`}
                <tspan dx={8} fill="var(--color-text-tertiary)">
                    {`target ${targetHz.toFixed(1)} Hz`}
                </tspan>
            </text>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 12}
                textAnchor="middle"
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
                className="tabular-nums"
            >
                {`Confidence ${confidenceText}`}
            </text>
        </>
    );
}

function WaitingHubReadout({ confidenceText }: { confidenceText: string }): ReactElement {
    return (
        <>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 74}
                textAnchor="middle"
                fill="var(--color-text-secondary)"
                fontSize={18}
                fontWeight={300}
            >
                Waiting for pitch
            </text>
            <text
                x={NEEDLE_CX}
                y={NEEDLE_CY - 12}
                textAnchor="middle"
                fill="var(--color-text-tertiary)"
                fontSize={11}
                fontWeight={500}
                className="tabular-nums"
            >
                {`Confidence ${confidenceText}`}
            </text>
        </>
    );
}

function HubReadoutSvg({
    cents,
    active,
    noteName,
    octave,
    frequency,
    confidenceText,
}: Omit<NeedleDisplayProps, 'confidence'>): ReactElement {
    return (
        <svg viewBox="0 0 1168 584" className="pointer-events-none absolute inset-0 h-full w-full" fill="none">
            <path d={HUB_FILL_PATH} fill="var(--color-screen)" />
            <path d={HUB_STROKE_PATH} stroke="var(--color-screen-grid-strong)" fill="none" />
            {active ? (
                <ActiveHubReadout
                    cents={cents}
                    noteName={noteName}
                    octave={octave}
                    frequency={frequency}
                    confidenceText={confidenceText}
                />
            ) : (
                <WaitingHubReadout confidenceText={confidenceText} />
            )}
        </svg>
    );
}

function resizeNeedleCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): void {
    const logicalWidth = canvas.clientWidth || DIAL_WIDTH;
    const logicalHeight = canvas.clientHeight || logicalWidth / 2;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(logicalWidth * dpr);
    canvas.height = Math.round(logicalHeight * dpr);
    ctx.setTransform((dpr * logicalWidth) / DIAL_WIDTH, 0, 0, (dpr * logicalHeight) / DIAL_HEIGHT, 0, 0);
}

function useNeedleCanvas({ cents, active, confidence }: Pick<NeedleDisplayProps, 'cents' | 'active' | 'confidence'>) {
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

        resizeNeedleCanvas(canvas, ctx);
        const observer = new ResizeObserver(() => resizeNeedleCanvas(canvas, ctx));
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
}: NeedleDisplayProps): ReactElement => {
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
