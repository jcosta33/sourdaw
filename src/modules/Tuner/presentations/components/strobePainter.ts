import { resolveToken } from '#/utils/UI/resolveToken';

import {
    buildNeedleHistorySegments,
    DIAL_HEIGHT,
    DIAL_WIDTH,
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    type NeedleZone,
} from './needleHistoryModel';

export const STROBE_INSIDE_RADIUS = 372;
export const STROBE_AXIS_RADIUS = STROBE_INSIDE_RADIUS + 4;
export const STROBE_DEFAULT_PHASE = 0.3;
export const STROBE_BAR_DUTY = 0.34;
export const STROBE_STILL_CENTS = 0.1;
export const STROBE_LOCK_CENTS = 2;
export const STROBE_MAX_DT_SECONDS = 0.1;
export const STROBE_RING_COUNTS = [12, 24, 48] as const;
export const STROBE_RING_STEP = (NEEDLE_RIM_RADIUS - 12 - STROBE_INSIDE_RADIUS) / 3;
export const STROBE_RING_GAP = 6;

export type StrobePhaseStep = {
    cents: number;
    active: boolean;
    dtMs: number;
    reducedMotion: boolean;
};

export type StrobeBarArc = {
    ringIndex: number;
    r0: number;
    r1: number;
    startDeg: number;
    endDeg: number;
};

export type StrobeCanvasFrame = {
    entries: readonly NeedleHistoryEntry[];
    nowMs: number;
    cents: number;
    active: boolean;
    phase: number;
};

type StrobeCanvasPalette = Record<NeedleZone, string> & {
    bar: string;
    lock: string;
};

export function strobeVelocity(cents: number, active: boolean): number {
    if (!active || !Number.isFinite(cents) || Math.abs(cents) < STROBE_STILL_CENTS) {
        return 0;
    }
    return Math.sign(cents) * Math.sqrt(Math.abs(cents)) * 0.15;
}

export function wrapStrobePhase(phase: number): number {
    if (!Number.isFinite(phase)) {
        return STROBE_DEFAULT_PHASE;
    }
    return ((phase % 1) + 1) % 1;
}

export function advanceStrobePhase(phase: number, step: StrobePhaseStep): number {
    const current = wrapStrobePhase(phase);
    if (step.reducedMotion || !step.active || !Number.isFinite(step.dtMs) || step.dtMs <= 0) {
        return current;
    }
    const dtSeconds = Math.min(step.dtMs / 1000, STROBE_MAX_DT_SECONDS);
    return wrapStrobePhase(current + strobeVelocity(step.cents, step.active) * dtSeconds);
}

export function isStrobeLocked(cents: number, active: boolean): boolean {
    return active && Number.isFinite(cents) && Math.abs(cents) < STROBE_LOCK_CENTS;
}

export function buildStrobeRingBars(phase: number): StrobeBarArc[] {
    const wrappedPhase = wrapStrobePhase(phase);
    const bars: StrobeBarArc[] = [];
    for (const [ringIndex, count] of STROBE_RING_COUNTS.entries()) {
        const widthDeg = 180 / count;
        const r0 = STROBE_INSIDE_RADIUS + 12 + ringIndex * STROBE_RING_STEP;
        const r1 = r0 + STROBE_RING_STEP - STROBE_RING_GAP;
        for (let index = 0; index <= count; index += 1) {
            const startDeg = Math.max(0, (index - 1 + wrappedPhase) * widthDeg);
            const endDeg = Math.min(180, (index - 1 + wrappedPhase + STROBE_BAR_DUTY) * widthDeg);
            if (endDeg > startDeg) {
                bars.push({ ringIndex, r0, r1, startDeg, endDeg });
            }
        }
    }
    return bars;
}

export function resolveStrobePalette(): StrobeCanvasPalette {
    return {
        tight: resolveToken('--color-device-scoring', '#bbcd93'),
        usable: resolveToken('--color-part-amber', '#cda75a'),
        far: resolveToken('--color-part-red', '#eb7e63'),
        bar: resolveToken('--color-scoring-bar', '#625d57'),
        lock: resolveToken('--color-scoring-lock', '#83945c'),
    };
}

export function paintStrobeCanvas(ctx: CanvasRenderingContext2D, frame: StrobeCanvasFrame): void {
    ctx.clearRect(0, 0, DIAL_WIDTH, DIAL_HEIGHT);

    const palette = resolveStrobePalette();
    const segments = buildNeedleHistorySegments(frame.entries, frame.nowMs, STROBE_INSIDE_RADIUS);
    ctx.lineCap = 'round';
    for (const segment of segments) {
        ctx.strokeStyle = palette[segment.zone];
        ctx.lineWidth = segment.lineWidth;
        ctx.beginPath();
        ctx.moveTo(segment.x1, segment.y1);
        ctx.lineTo(segment.x2, segment.y2);
        ctx.stroke();
    }

    if (!frame.active) {
        return;
    }

    const locked = isStrobeLocked(frame.cents, frame.active);
    ctx.fillStyle = locked ? palette.lock : palette.bar;
    for (const bar of buildStrobeRingBars(frame.phase)) {
        const startRad = Math.PI + (bar.startDeg * Math.PI) / 180;
        const endRad = Math.PI + (bar.endDeg * Math.PI) / 180;
        ctx.beginPath();
        ctx.arc(NEEDLE_CX, NEEDLE_CY, bar.r1, startRad, endRad, false);
        ctx.arc(NEEDLE_CX, NEEDLE_CY, bar.r0, endRad, startRad, true);
        ctx.closePath();
        ctx.fill();
    }
}
