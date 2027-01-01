import { type RefObject } from 'react';

import { drawWaveform } from '../../../renderers/waveform/waveformRenderer';
import { readDevicePixelRatio, shiftBeatLayer, type WaveformScene } from '../../../renderers/waveform/waveformScene';

import { useWaveformViewport, type WaveformViewportFrame, type WaveformViewportSize } from './useWaveformViewport';

type UseWaveformEditorRendererOptions = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    scrollerRef: RefObject<HTMLDivElement | null>;
    leftBeatRef: RefObject<number>;
    /** Moved with every paint, so what stands on it never parts from the canvas. */
    layerRef: RefObject<HTMLDivElement | null>;
    scene: WaveformScene;
    beatWidth: number;
    /** How far a marker drag holds the view away from the left beat. */
    shiftBeats: number;
};

export const useWaveformEditorRenderer = (
    options: UseWaveformEditorRendererOptions
): { size: WaveformViewportSize; spacerWidth: number; handleScroll: () => void } => {
    const { clipId, canvasRef, scrollerRef, leftBeatRef, layerRef, scene, beatWidth, shiftBeats } = options;

    const paint = (frame: WaveformViewportFrame): void => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const drawn = {
            ...frame,
            leftBeat: frame.leftBeat - shiftBeats,
            beatWidth,
            devicePixelRatio: readDevicePixelRatio(),
        };
        drawWaveform({ canvas, frame: drawn, scene });
        if (layerRef.current) {
            shiftBeatLayer(layerRef.current, drawn);
        }
    };

    return useWaveformViewport({
        clipId,
        scrollerRef,
        leftBeatRef,
        hasContent: scene.timeline.clipWindow !== null,
        openingBeat: scene.timeline.openingBeat,
        contentStartBeat: scene.timeline.contentStartBeat,
        contentEndBeat: scene.timeline.contentEndBeat,
        beatWidth,
        shiftBeats,
        paint,
    });
};
