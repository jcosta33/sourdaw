import { type RefObject } from 'react';

import { drawWaveform } from '../../../renderers/waveform/waveformRenderer';
import { type WaveformScene } from '../../../renderers/waveform/waveformScene';

import { useWaveformViewport, type WaveformViewportFrame, type WaveformViewportSize } from './useWaveformViewport';

type UseWaveformEditorRendererOptions = {
    clipId: string;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    scrollerRef: RefObject<HTMLDivElement | null>;
    leftBeatRef: RefObject<number>;
    scene: WaveformScene;
    beatWidth: number;
    /** How far a marker drag holds the view away from the left beat. */
    shiftBeats: number;
};

export const useWaveformEditorRenderer = (
    options: UseWaveformEditorRendererOptions
): { size: WaveformViewportSize; spacerWidth: number; handleScroll: () => void } => {
    const { clipId, canvasRef, scrollerRef, leftBeatRef, scene, beatWidth, shiftBeats } = options;

    const paint = (frame: WaveformViewportFrame): void => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        drawWaveform({
            canvas,
            devicePixelRatio: window.devicePixelRatio || 1,
            frame: { ...frame, leftBeat: frame.leftBeat - shiftBeats, beatWidth },
            scene,
        });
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
