import { useEffect, type RefObject } from 'react';

import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

import { drawWaveform } from '../../../renderers/waveform/waveformRenderer';

import { type WaveformWarpState } from './waveformModel';

type UseWaveformEditorRendererOptions = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    bufferId: string;
    zoom: number;
    bufferVersion: number;
    warpState: WaveformWarpState;
    beatWidth: number;
};

type DrawWaveformOptions = Omit<UseWaveformEditorRendererOptions, 'bufferVersion'>;

const drawCurrentWaveform = (options: DrawWaveformOptions): void => {
    const { canvasRef, containerRef, bufferId, zoom, warpState, beatWidth } = options;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) {
        return;
    }
    const width = container.clientWidth * zoom;
    const height = container.clientHeight;
    const peaks = getCachedAudioBufferWaveformPeaks({ bufferId, numBins: Math.floor(width) });
    const hasBuffer = getCachedAudioBuffer({ bufferId }) !== null;
    drawWaveform({
        canvas,
        width,
        height,
        devicePixelRatio: window.devicePixelRatio || 1,
        peaks,
        hasBuffer,
        beatWidth,
        warpState,
    });
};

export const useWaveformEditorRenderer = (options: UseWaveformEditorRendererOptions): void => {
    const { canvasRef, containerRef, bufferId, zoom, bufferVersion, warpState, beatWidth } = options;
    useEffect(() => {
        drawCurrentWaveform({ canvasRef, containerRef, bufferId, zoom, warpState, beatWidth });
    }, [bufferId, zoom, bufferVersion, warpState, beatWidth, canvasRef, containerRef]);
    useEffect(() => {
        const drawCurrent = (): void => {
            drawCurrentWaveform({ canvasRef, containerRef, bufferId, zoom, warpState, beatWidth });
        };
        const observer = new ResizeObserver(drawCurrent);
        if (containerRef.current) {
            observer.observe(containerRef.current);
        }
        return () => observer.disconnect();
    }, [bufferId, zoom, warpState, beatWidth, canvasRef, containerRef]);
};
