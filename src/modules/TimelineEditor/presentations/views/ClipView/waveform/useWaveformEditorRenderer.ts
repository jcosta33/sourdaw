import { useEffect, type RefObject } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { resolveWarpMap, warpedBeatAtSource } from '#/utils/audioWarpMap';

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
    projectBaseTempo: number;
};

type DrawWaveformOptions = Omit<UseWaveformEditorRendererOptions, 'bufferVersion'>;

const drawCurrentWaveform = (options: DrawWaveformOptions): void => {
    const { canvasRef, containerRef, bufferId, zoom, warpState, beatWidth, projectBaseTempo } = options;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) {
        return;
    }
    const buffer = getCachedAudioBuffer({ bufferId });
    const hasBuffer = buffer !== null;
    const sourceDurationSeconds = buffer?.duration ?? 0;
    const warpMap = hasBuffer && sourceDurationSeconds > 0 ? resolveWarpMap(warpState, projectBaseTempo) : null;
    const baseWidth = container.clientWidth * zoom;
    let width = baseWidth;
    if (warpMap) {
        width = Math.max(baseWidth, Math.ceil(warpedBeatAtSource(warpMap, sourceDurationSeconds) * beatWidth));
    }
    const height = container.clientHeight;
    const peaks = getCachedAudioBufferWaveformPeaks({ bufferId, numBins: Math.floor(width) });
    drawWaveform({
        canvas,
        width,
        height,
        devicePixelRatio: window.devicePixelRatio || 1,
        peaks,
        hasBuffer,
        beatWidth,
        warpState,
        warpMap,
        sourceDurationSeconds,
    });
};

export const useWaveformEditorRenderer = (options: UseWaveformEditorRendererOptions): void => {
    const { canvasRef, containerRef, bufferId, zoom, bufferVersion, warpState, beatWidth, projectBaseTempo } = options;
    const fontRevision = useFontRevision();
    useEffect(() => {
        drawCurrentWaveform({ canvasRef, containerRef, bufferId, zoom, warpState, beatWidth, projectBaseTempo });
    }, [bufferId, zoom, bufferVersion, warpState, beatWidth, projectBaseTempo, canvasRef, containerRef, fontRevision]);
    useEffect(() => {
        const drawCurrent = (): void => {
            drawCurrentWaveform({ canvasRef, containerRef, bufferId, zoom, warpState, beatWidth, projectBaseTempo });
        };
        const observer = new ResizeObserver(drawCurrent);
        if (containerRef.current) {
            observer.observe(containerRef.current);
        }
        return () => observer.disconnect();
    }, [bufferId, zoom, warpState, beatWidth, projectBaseTempo, canvasRef, containerRef]);
};
