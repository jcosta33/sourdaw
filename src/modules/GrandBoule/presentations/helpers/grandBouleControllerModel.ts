import { clamp } from '#/utils/Math/clamp';

import { type GrandBouleMidiCalibration } from '../../models/GrandBouleMidiCalibration';

import { damperLiftFraction } from './grandBouleStringsModel';

export const CONTROLLER_SVG_WIDTH = 572;
export const CONTROLLER_SVG_HEIGHT = 400;
export const VELOCITY_HISTOGRAM_BINS = 16;
export const VELOCITY_HISTOGRAM_MAX_SAMPLES = 128;

export type VelocityHistogramSnapshot = {
    bins: readonly number[];
    count: number;
};

export type VelocityHistogramBar = {
    binIndex: number;
    path: string;
    active: boolean;
};

export type VelocityCrosshair = {
    cx: number;
    cy: number;
    guidePath: string;
};

export type ControllerYTick = {
    y: number;
    label: string;
};

export type ControllerXTick = {
    x: number;
    anchor: 'start' | 'middle' | 'end';
    label: string;
};

export type VelocityCurveGeometry = {
    gridPath: string;
    axisPath: string;
    linearRefPath: string;
    curvePath: string;
    areaPath: string;
    bars: readonly VelocityHistogramBar[];
    crosshair: VelocityCrosshair | null;
    yTicks: readonly ControllerYTick[];
    xTicks: readonly ControllerXTick[];
};

export type PedalCurveGeometry = {
    gridPath: string;
    axisPath: string;
    holdLinePath: string;
    curvePath: string;
    areaPath: string;
    dotX: number;
    dotY: number;
    guidePath: string;
    thresholdX: number;
    thresholdTickPath: string;
    liftStartsY: number;
    pedalLabel: {
        x: number;
        y: number;
        anchor: 'start' | 'end';
    };
    pedalPercent: number;
    liftedPercent: number;
    holdTextX: number;
    holdTextY: number;
    yTicks: readonly ControllerYTick[];
    xTicks: readonly ControllerXTick[];
};

const VELOCITY_X0 = 44;
const VELOCITY_Y0 = 368;
const VELOCITY_W = 356;
const VELOCITY_H = 324;
const VELOCITY_HX = 424;
const VELOCITY_CURVE_SEGMENTS = 80;
const VELOCITY_HISTOGRAM_MAX_WIDTH = 124;

const PEDAL_X0 = 52;
const PEDAL_Y0 = 368;
const PEDAL_W = 504;
const PEDAL_H = 324;
const PEDAL_CURVE_SEGMENTS = 100;

export function shapeCalibrationVelocity(normalizedVelocity: number, calibration: GrandBouleMidiCalibration): number {
    const clamped = clamp(normalizedVelocity, 0, 1);
    const span = calibration.velocityCeiling - calibration.velocityFloor;
    return calibration.velocityFloor + clamped ** calibration.velocityCurveExponent * span;
}

export function invertCalibrationVelocity(
    outputVelocity: number,
    calibration: GrandBouleMidiCalibration
): { input: number; output: number } {
    const out = clamp(outputVelocity, 0, 1);
    const span = Math.max(1e-6, calibration.velocityCeiling - calibration.velocityFloor);
    const normalized = clamp((out - calibration.velocityFloor) / span, 0, 1);
    const input = normalized ** (1 / calibration.velocityCurveExponent);
    return { input, output: shapeCalibrationVelocity(input, calibration) };
}

function velocityToBinIndex(velocity: number): number {
    return Math.min(VELOCITY_HISTOGRAM_BINS - 1, Math.max(0, Math.floor(velocity / 8)));
}

export class VelocitySampleRing {
    private readonly buffer = new Float64Array(VELOCITY_HISTOGRAM_MAX_SAMPLES);
    private start = 0;
    private count = 0;

    push(velocity: number): void {
        if (!Number.isFinite(velocity)) {
            return;
        }
        const end = (this.start + this.count) % VELOCITY_HISTOGRAM_MAX_SAMPLES;
        this.buffer[end] = clamp(velocity, 0, 127);
        if (this.count < VELOCITY_HISTOGRAM_MAX_SAMPLES) {
            this.count += 1;
        } else {
            this.start = (this.start + 1) % VELOCITY_HISTOGRAM_MAX_SAMPLES;
        }
    }

    clear(): void {
        this.start = 0;
        this.count = 0;
    }

    snapshot(): VelocityHistogramSnapshot {
        const bins = Array.from({ length: VELOCITY_HISTOGRAM_BINS }, () => 0);
        for (let index = 0; index < this.count; index += 1) {
            const sample = this.buffer[(this.start + index) % VELOCITY_HISTOGRAM_MAX_SAMPLES] ?? 0;
            const binIndex = velocityToBinIndex(sample);
            bins[binIndex] = (bins[binIndex] ?? 0) + 1;
        }
        return { bins, count: this.count };
    }
}

function velocityX(value: number): number {
    return VELOCITY_X0 + value * VELOCITY_W;
}

function velocityY(value: number): number {
    return VELOCITY_Y0 - value * VELOCITY_H;
}

function buildVelocityHistogramBars(
    bins: readonly number[],
    lastVelocity: number | null
): readonly VelocityHistogramBar[] {
    let peak = 1;
    for (const count of bins) {
        if (count > peak) {
            peak = count;
        }
    }

    let activeBin = -1;
    if (lastVelocity !== null) {
        activeBin = velocityToBinIndex(lastVelocity);
    }

    const barHeight = (VELOCITY_H * 128) / 127 / VELOCITY_HISTOGRAM_BINS;
    const bars: VelocityHistogramBar[] = [];

    for (let binIndex = 0; binIndex < VELOCITY_HISTOGRAM_BINS; binIndex += 1) {
        const count = bins[binIndex] ?? 0;
        if (count <= 0) {
            continue;
        }
        const widthStr = ((count / peak) * VELOCITY_HISTOGRAM_MAX_WIDTH).toFixed(1);
        const yStr = (VELOCITY_Y0 - (binIndex + 1) * barHeight + 1).toFixed(2);
        const hStr = (barHeight - 2).toFixed(2);
        bars.push({
            binIndex,
            path: `M${VELOCITY_HX} ${yStr}h${widthStr}v${hStr}h-${widthStr}z`,
            active: binIndex === activeBin,
        });
    }

    return bars;
}

function buildVelocityCrosshair(
    calibration: GrandBouleMidiCalibration,
    lastVelocity: number | null
): VelocityCrosshair | null {
    if (lastVelocity === null) {
        return null;
    }
    const { input, output } = invertCalibrationVelocity(lastVelocity / 127, calibration);
    const cx = Number(velocityX(input).toFixed(1));
    const cy = Number(velocityY(output).toFixed(1));
    return {
        cx,
        cy,
        guidePath: `M${cx.toFixed(1)} ${VELOCITY_Y0}V${cy.toFixed(1)}H${VELOCITY_HX - 4}`,
    };
}

export function buildVelocityCurveGeometry({
    calibration,
    bins,
    lastVelocity,
}: {
    calibration: GrandBouleMidiCalibration;
    bins: readonly number[];
    lastVelocity: number | null;
}): VelocityCurveGeometry {
    let gridPath = '';
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
        const gy = velocityY(fraction) + 0.5;
        const gx = velocityX(fraction) + 0.5;
        gridPath += `M${VELOCITY_X0} ${gy}H556M${gx} ${VELOCITY_Y0 - VELOCITY_H}V${VELOCITY_Y0}`;
    }

    let curvePath = '';
    for (let step = 0; step <= VELOCITY_CURVE_SEGMENTS; step += 1) {
        const t = step / VELOCITY_CURVE_SEGMENTS;
        const cmd = step > 0 ? 'L' : 'M';
        const px = velocityX(t).toFixed(2);
        const py = velocityY(shapeCalibrationVelocity(t, calibration)).toFixed(2);
        curvePath += `${cmd}${px} ${py}`;
    }

    const xEnd = VELOCITY_X0 + VELOCITY_W;
    const yTop = VELOCITY_Y0 - VELOCITY_H;

    return {
        gridPath,
        axisPath: `M${VELOCITY_X0} ${VELOCITY_Y0 + 0.5}H556M${VELOCITY_X0 + 0.5} ${yTop}V${VELOCITY_Y0}`,
        linearRefPath: `M${VELOCITY_X0} ${VELOCITY_Y0}L${xEnd} ${yTop}`,
        curvePath,
        areaPath: `${curvePath}L${xEnd} ${VELOCITY_Y0}H${VELOCITY_X0}Z`,
        bars: buildVelocityHistogramBars(bins, lastVelocity),
        crosshair: buildVelocityCrosshair(calibration, lastVelocity),
        yTicks: [0, 64, 127].map((value) => ({
            y: velocityY(value / 127) + 4,
            label: String(value),
        })),
        xTicks: [
            { x: VELOCITY_X0, anchor: 'start', label: '0' },
            { x: velocityX(0.5), anchor: 'middle', label: 'Played' },
            { x: xEnd, anchor: 'end', label: '127' },
        ],
    };
}

function pedalX(value: number): number {
    return PEDAL_X0 + value * PEDAL_W;
}

function pedalY(value: number): number {
    return PEDAL_Y0 - value * PEDAL_H;
}

function buildPedalLabelPosition(
    now: number,
    liftedNow: number,
    dotX: number,
    dotY: number
): { x: number; y: number; anchor: 'start' | 'end' } {
    let x = dotX + 12;
    let anchor: 'start' | 'end' = 'start';
    if (now > 0.8) {
        x = dotX - 12;
        anchor = 'end';
    }

    let y = dotY + 20;
    if (liftedNow < 0.12) {
        y = dotY - 30;
    }

    return { x, y, anchor };
}

function pedalXTickAnchor(percent: number): 'start' | 'middle' | 'end' {
    if (percent === 0) {
        return 'start';
    }
    if (percent === 100) {
        return 'end';
    }
    return 'middle';
}

export function buildPedalCurveGeometry({
    sustain,
    sustainThreshold,
}: {
    sustain: number;
    sustainThreshold: number;
}): PedalCurveGeometry {
    const now = clamp(sustain, 0, 1);
    const threshold = clamp(sustainThreshold, 0, 0.5);
    const yTop = PEDAL_Y0 - PEDAL_H;

    let gridPath = '';
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
        gridPath += `M${PEDAL_X0} ${pedalY(fraction) + 0.5}H556`;
    }

    let curvePath = '';
    for (let step = 0; step <= PEDAL_CURVE_SEGMENTS; step += 1) {
        const t = step / PEDAL_CURVE_SEGMENTS;
        const cmd = step > 0 ? 'L' : 'M';
        const px = pedalX(t).toFixed(2);
        const py = pedalY(damperLiftFraction(t, threshold)).toFixed(2);
        curvePath += `${cmd}${px} ${py}`;
    }

    const liftedNow = damperLiftFraction(now, threshold);
    const dotX = pedalX(now);
    const dotY = pedalY(liftedNow);
    const thresholdX = pedalX(threshold);

    return {
        gridPath,
        axisPath: `M${PEDAL_X0} ${PEDAL_Y0 + 0.5}H556M${PEDAL_X0 + 0.5} ${yTop}V${PEDAL_Y0}`,
        holdLinePath: `M${pedalX(0.5) + 0.5} ${yTop}V${PEDAL_Y0}`,
        curvePath,
        areaPath: `${curvePath}V${PEDAL_Y0}H${PEDAL_X0}Z`,
        dotX,
        dotY,
        guidePath: `M${dotX.toFixed(2)} ${PEDAL_Y0}V${dotY.toFixed(2)}`,
        thresholdX,
        thresholdTickPath: `M${thresholdX.toFixed(2)} ${PEDAL_Y0 - 5}v10`,
        liftStartsY: PEDAL_Y0 - 12,
        pedalLabel: buildPedalLabelPosition(now, liftedNow, dotX, dotY),
        pedalPercent: Math.round(now * 100),
        liftedPercent: Math.round(liftedNow * 100),
        holdTextX: pedalX(0.5) - 8,
        holdTextY: pedalY(0.9),
        yTicks: [0, 50, 100].map((value) => ({
            y: pedalY(value / 100) + 4,
            label: `${value}%`,
        })),
        xTicks: [0, 50, 100].map((value) => ({
            x: pedalX(value / 100),
            anchor: pedalXTickAnchor(value),
            label: `${value}%`,
        })),
    };
}
