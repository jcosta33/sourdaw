/**
 * The spectrum's canvas: the levels of the analyser on the output, in dB relative to full scale.
 */
import { type RefObject } from 'react';

import { resolveToken } from '#/utils/UI/resolveToken';

import { correctAnalyserLevels, spectrumAxis, spectrumHasSound } from '../../models/FermenterSpectrum';
import { drawSpectrum, type SpectrumPicture } from '../renderers/drawSpectrum';

import { type PictureSurface, useTapPicture } from './useTapPicture';
import { FORCED_COLORS_QUERY } from './watchCanvasSurroundings';

function readColors(): Pick<SpectrumPicture, 'stroke' | 'grid' | 'fill'> {
    if (window.matchMedia(FORCED_COLORS_QUERY).matches) {
        return { stroke: 'CanvasText', grid: 'GrayText', fill: false };
    }
    return {
        stroke: resolveToken('--color-device-fermenter', 'CanvasText'),
        grid: resolveToken('--color-screen-grid', 'GrayText'),
        fill: true,
    };
}

function levelReader(analyser: AnalyserNode): () => Float32Array | null {
    const levels = new Float32Array(analyser.frequencyBinCount);
    return () => {
        analyser.getFloatFrequencyData(levels);
        correctAnalyserLevels(levels);
        return spectrumHasSound(levels, analyser.context.sampleRate) ? levels : null;
    };
}

function drawLevels({ context, ...size }: PictureSurface, levels: Float32Array | null, sampleRate: number): void {
    const axis = spectrumAxis(sampleRate);
    drawSpectrum(context, { ...size, levels, sampleRate, axis, ...readColors() });
}

type SpectrumPictureOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    analyser: AnalyserNode | null;
    /** The engine's sample rate, which the axis is laid out from. */
    sampleRate: number;
    visible: boolean;
};

/** Returns whether the picture shows sound. */
export function useSpectrumPicture({ canvasRef, analyser, sampleRate, visible }: SpectrumPictureOptions): boolean {
    return useTapPicture({ canvasRef, analyser, visible, reader: levelReader, draw: drawLevels, setting: sampleRate });
}
