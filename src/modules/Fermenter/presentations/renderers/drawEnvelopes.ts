/**
 * Draws both envelopes on one picture: the one that can be dragged in the device colour with a quiet fill and
 * three handles, the other as a thin line. The axis is made of segments, not of time: attack, decay and release
 * are each as wide as their knob has turned, so a handle moves like its knob, and the held sustain is fixed.
 */
import { knobFraction } from '#/components/daw/knobArc';

import {
    attackLevel,
    decayLevel,
    ENVELOPE_TIME_RANGES,
    type EnvelopeSettings,
    releaseLevel,
} from '../../models/FermenterEnvelopeShape';

/** The clear sides, the band above for the names and the band below for the stages' names. */
export const ENVELOPE_INSET = 12;
const PLOT_TOP = 28;
const PLOT_FOOT = 20;
/** The widest each timed stage can be, and the width of the held sustain, as shares of the plot. */
export const ENVELOPE_STAGE_SHARE = 0.28;
export const ENVELOPE_SUSTAIN_SHARE = 0.16;
export const ENVELOPE_MIN_STAGE_PX = 6;
/** How near a press has to be to take a handle. */
const HANDLE_REACH = 24;
const HANDLE_RADIUS = 4;
const LINE_WIDTH = 1.4;
const OTHER_LINE_WIDTH = 1;
const FILL_OPACITY = 0.12;
const STEPS_PER_STAGE = 32;
const GRID_LEVELS = [1, 0.5, 0];

export type EnvelopePlot = { left: number; width: number; top: number; bottom: number };

export type EnvelopeHandle = 'attack' | 'decay' | 'release';

/** Where each stage ends, and the height of the sustain. */
export type EnvelopeGeometry = {
    attackEnd: number;
    decayEnd: number;
    sustainEnd: number;
    releaseEnd: number;
    sustainY: number;
};

export type EnvelopeContext = Pick<
    CanvasRenderingContext2D,
    | 'setTransform'
    | 'clearRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'closePath'
    | 'arc'
    | 'fill'
    | 'stroke'
    | 'fillStyle'
    | 'strokeStyle'
    | 'globalAlpha'
    | 'lineWidth'
    | 'lineJoin'
>;

export type EnvelopeScene = { chosen: EnvelopeSettings; other: EnvelopeSettings };

export type EnvelopeFrame = {
    /** The picture's size in CSS pixels. */
    width: number;
    height: number;
    pixelRatio: number;
    accent: string;
    reference: string;
    grid: string;
    fill: boolean;
};

export function envelopePlot(width: number, height: number): EnvelopePlot {
    return { left: ENVELOPE_INSET, width: width - 2 * ENVELOPE_INSET, top: PLOT_TOP, bottom: height - PLOT_FOOT };
}

const levelY = (level: number, plot: EnvelopePlot): number => plot.bottom - level * (plot.bottom - plot.top);

/** A timed stage's share of the plot's width: as far as its knob has turned, of the widest a stage can be. */
export function envelopeStageShare(stage: EnvelopeHandle, time: number): number {
    return knobFraction(time, { ...ENVELOPE_TIME_RANGES[stage], scale: 'log' }) * ENVELOPE_STAGE_SHARE;
}

function stageWidth(stage: EnvelopeHandle, time: number, plot: EnvelopePlot): number {
    return Math.max(ENVELOPE_MIN_STAGE_PX, envelopeStageShare(stage, time) * plot.width);
}

export function envelopeGeometry(settings: EnvelopeSettings, plot: EnvelopePlot): EnvelopeGeometry {
    const attackEnd = plot.left + stageWidth('attack', settings.attack, plot);
    const decayEnd = attackEnd + stageWidth('decay', settings.decay, plot);
    const sustainEnd = decayEnd + ENVELOPE_SUSTAIN_SHARE * plot.width;
    const releaseEnd = sustainEnd + stageWidth('release', settings.release, plot);

    return { attackEnd, decayEnd, sustainEnd, releaseEnd, sustainY: levelY(settings.sustain, plot) };
}

function handlePoints(geometry: EnvelopeGeometry, plot: EnvelopePlot): [EnvelopeHandle, number, number][] {
    return [
        ['attack', geometry.attackEnd, plot.top],
        ['decay', geometry.decayEnd, geometry.sustainY],
        ['release', geometry.releaseEnd, plot.bottom],
    ];
}

/** The nearest handle within reach of a point, or `null`. */
export function envelopeHandleAt(
    geometry: EnvelopeGeometry,
    plot: EnvelopePlot,
    x: number,
    y: number
): EnvelopeHandle | null {
    let nearest: EnvelopeHandle | null = null;
    let distance = HANDLE_REACH;
    for (const [handle, handleX, handleY] of handlePoints(geometry, plot)) {
        const away = Math.hypot(x - handleX, y - handleY);
        if (away <= distance) {
            nearest = handle;
            distance = away;
        }
    }
    return nearest;
}

/** Adds one stage's curve to the path, from its share 0 at `from` to its share 1 at `to`. */
function traceStage(
    context: EnvelopeContext,
    plot: EnvelopePlot,
    { from, to }: { from: number; to: number },
    level: (share: number) => number
): void {
    for (let step = 0; step <= STEPS_PER_STAGE; step++) {
        const share = step / STEPS_PER_STAGE;
        context.lineTo(from + share * (to - from), levelY(level(share), plot));
    }
}

function traceEnvelope(context: EnvelopeContext, settings: EnvelopeSettings, plot: EnvelopePlot): void {
    const { attackEnd, decayEnd, sustainEnd, releaseEnd } = envelopeGeometry(settings, plot);
    const { sustain } = settings;

    context.moveTo(plot.left, plot.bottom);
    traceStage(context, plot, { from: plot.left, to: attackEnd }, attackLevel);
    traceStage(context, plot, { from: attackEnd, to: decayEnd }, (share) => decayLevel(share, sustain));
    context.lineTo(sustainEnd, levelY(sustain, plot));
    traceStage(context, plot, { from: sustainEnd, to: releaseEnd }, (share) => releaseLevel(share, sustain));
}

function drawGrid(context: EnvelopeContext, plot: EnvelopePlot, color: string): void {
    context.strokeStyle = color;
    context.lineWidth = 1;
    context.beginPath();
    for (const level of GRID_LEVELS) {
        const y = levelY(level, plot);
        context.moveTo(plot.left, y);
        context.lineTo(plot.left + plot.width, y);
    }
    context.stroke();
}

function drawLine(
    context: EnvelopeContext,
    settings: EnvelopeSettings,
    plot: EnvelopePlot,
    { color, lineWidth }: { color: string; lineWidth: number }
): void {
    context.beginPath();
    traceEnvelope(context, settings, plot);
    context.strokeStyle = color;
    context.lineWidth = lineWidth;
    context.lineJoin = 'round';
    context.stroke();
}

function drawChosen(
    context: EnvelopeContext,
    settings: EnvelopeSettings,
    plot: EnvelopePlot,
    frame: EnvelopeFrame
): void {
    if (frame.fill) {
        context.beginPath();
        traceEnvelope(context, settings, plot);
        context.lineTo(plot.left, plot.bottom);
        context.closePath();
        context.fillStyle = frame.accent;
        context.globalAlpha = FILL_OPACITY;
        context.fill();
        context.globalAlpha = 1;
    }

    drawLine(context, settings, plot, { color: frame.accent, lineWidth: LINE_WIDTH });

    context.fillStyle = frame.accent;
    for (const [, x, y] of handlePoints(envelopeGeometry(settings, plot), plot)) {
        context.beginPath();
        context.arc(x, y, HANDLE_RADIUS, 0, Math.PI * 2);
        context.fill();
    }
}

export function drawEnvelopes(context: EnvelopeContext, scene: EnvelopeScene, frame: EnvelopeFrame): void {
    const plot = envelopePlot(frame.width, frame.height);

    context.setTransform(frame.pixelRatio, 0, 0, frame.pixelRatio, 0, 0);
    context.clearRect(0, 0, frame.width, frame.height);
    drawGrid(context, plot, frame.grid);
    drawLine(context, scene.other, plot, { color: frame.reference, lineWidth: OTHER_LINE_WIDTH });
    drawChosen(context, scene.chosen, plot, frame);
}
