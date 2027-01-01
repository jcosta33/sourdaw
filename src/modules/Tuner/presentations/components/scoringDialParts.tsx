import { type ReactElement } from 'react';

import {
    classifyNeedleZone,
    computeTargetHz,
    DIAL_HEIGHT,
    DIAL_WIDTH,
    formatSignedCents,
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleZone,
    polarToDialPoint,
} from './needleHistoryModel';

export type ScoringDialProps = {
    cents: number;
    active: boolean;
    confidence: number;
    noteName: string;
    octave: number;
    frequency: number;
    confidenceText: string;
};

export type HubReadoutProps = Omit<ScoringDialProps, 'confidence'> & {
    waitingMessage?: string;
};

export const ZONE_FILL_VARS: Record<NeedleZone, string> = {
    tight: 'var(--color-device-scoring)',
    usable: 'var(--color-part-amber)',
    far: 'var(--color-part-red)',
};

export function pointString(cents: number, radius: number): string {
    const { x, y } = polarToDialPoint(cents, radius);
    return `${x.toFixed(2)} ${y.toFixed(2)}`;
}

export function rayPath(cents: number, r0: number, r1: number): string {
    return `M${pointString(cents, r0)}L${pointString(cents, r1)}`;
}

export function sectorPath(c0: number, c1: number, r0: number, r1: number): string {
    return (
        `M${pointString(c0, r0)}L${pointString(c0, r1)}` +
        `A${r1} ${r1} 0 0 1 ${pointString(c1, r1)}` +
        `L${pointString(c1, r0)}` +
        `A${r0} ${r0} 0 0 0 ${pointString(c0, r0)}Z`
    );
}

export function arcPath(radius: number): string {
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
    let labelCents = cents;
    if (Math.abs(cents) === 10) {
        labelCents = cents * 1.13;
    }
    const { x, y } = polarToDialPoint(labelCents, NEEDLE_RIM_RADIUS - 27);
    const sign = cents > 0 ? '+' : '\u2212';
    return {
        key: cents,
        x: x.toFixed(1),
        y: (y + 4).toFixed(1),
        text: `${sign}${Math.abs(cents)}`,
    };
});

export function RimZonesAndRuler(): ReactElement {
    return (
        <>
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
        </>
    );
}

const HUB_FILL_PATH = `${arcPath(NEEDLE_HUB_RADIUS)}Z`;
const HUB_STROKE_PATH = arcPath(NEEDLE_HUB_RADIUS);

function ActiveHubReadout({
    cents,
    noteName,
    octave,
    frequency,
    confidenceText,
}: Pick<ScoringDialProps, 'cents' | 'noteName' | 'octave' | 'frequency' | 'confidenceText'>): ReactElement {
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

function WaitingHubReadout({
    confidenceText,
    waitingMessage = 'Waiting for pitch',
}: {
    confidenceText: string;
    waitingMessage?: string;
}): ReactElement {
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
                {waitingMessage}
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

export function HubReadoutSvg({
    cents,
    active,
    noteName,
    octave,
    frequency,
    confidenceText,
    waitingMessage,
}: HubReadoutProps): ReactElement {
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
                <WaitingHubReadout confidenceText={confidenceText} waitingMessage={waitingMessage} />
            )}
        </svg>
    );
}

export function resizeDialCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): void {
    const logicalWidth = canvas.clientWidth || DIAL_WIDTH;
    const logicalHeight = canvas.clientHeight || logicalWidth / 2;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(logicalWidth * dpr);
    canvas.height = Math.round(logicalHeight * dpr);
    ctx.setTransform((dpr * logicalWidth) / DIAL_WIDTH, 0, 0, (dpr * logicalHeight) / DIAL_HEIGHT, 0, 0);
}
