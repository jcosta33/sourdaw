/**
 * Keeps a Signal Flow cell's small picture current. The drawings are the tabs' own, without their words,
 * axis marks and handles, and they are redrawn only when their values, the size or the theme change.
 */
import { type RefObject } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import { type FermenterFilterSetting } from '../../models/FermenterFilterResponse';
import { fermenterWaveLines, type FermenterWaveLinesPatch } from '../../models/FermenterWaveLines';
import { drawEffectPicture, type EffectPictureShapes } from '../renderers/drawEffectPicture';
import { drawFilterCurve } from '../renderers/drawFilterCurve';
import { drawOscillatorLines } from '../renderers/drawOscillatorLines';

import { type PictureFrame, useCanvasPicture } from './useCanvasPicture';
import { curveOf } from './useFilterPicture';

export type StagePicture =
    | { kind: 'shapes'; shapes: EffectPictureShapes }
    | { kind: 'filter'; setting: FermenterFilterSetting }
    | { kind: 'oscillator'; patch: FermenterWaveLinesPatch }
    /** The oscillator's front line alone: the wave as it leaves the warp. */
    | { kind: 'warp'; patch: FermenterWaveLinesPatch; on: boolean };

/** The clear space above and below a small picture, so that a line at an edge stays whole. */
const MARGIN = 2;

function calculatedLines(patch: FermenterWaveLinesPatch): readonly Float32Array[] {
    const result = fermenterWaveLines(patch);
    return result.kind === 'calculated' ? result.lines : [];
}

function warpShapes(patch: FermenterWaveLinesPatch, on: boolean): EffectPictureShapes {
    const front = calculatedLines(patch).at(-1) ?? new Float32Array(0);
    const last = front.length - 1;
    const points = Array.from(front, (sample, index) => ({ x: index / last, y: 0.5 + sample / 2 }));

    const lines = [{ points, reference: !on }];
    return { grid: { across: [], up: [] }, lines, pulses: [], dot: null, quiet: false };
}

function drawStagePicture(context: CanvasRenderingContext2D, picture: StagePicture, frame: PictureFrame): void {
    const { width, height, pixelRatio, accent, fill } = frame;
    const margins = { top: MARGIN, foot: MARGIN };

    if (picture.kind === 'filter') {
        const plot = { top: MARGIN, bottom: height - MARGIN };
        const curve = curveOf(picture.setting, width);
        drawFilterCurve(context, {
            width,
            height,
            pixelRatio,
            plot,
            ...curve,
            // A dot on the curve looks like a handle. Without a curve it is all the picture has to show.
            dot: curve.levels ? null : curve.dot,
            stroke: accent,
            grid: 'transparent',
            fill,
        });
        return;
    }

    if (picture.kind === 'oscillator') {
        drawOscillatorLines(context, {
            width,
            height,
            pixelRatio,
            lines: calculatedLines(picture.patch),
            // Without a fill the colours are forced, where the system's own ground stands behind the lines.
            ground: fill ? resolveToken('--color-screen', 'Canvas') : 'Canvas',
            stroke: accent,
            fade: fill,
        });
        return;
    }

    const shapes = picture.kind === 'warp' ? warpShapes(picture.patch, picture.on) : picture.shapes;
    drawEffectPicture(context, shapes, { ...frame, margins });
}

export function useStagePicture(
    canvasRef: RefObject<HTMLCanvasElement | null>,
    picture: StagePicture,
    visible: boolean
): void {
    useCanvasPicture({ canvasRef, visible, scene: picture, draw: drawStagePicture });
}
