import { warpedBeatAtSource, type WarpMap } from '#/utils/audioWarpMap';
import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { type WaveformWarpState } from '../../views/ClipView/waveform/waveformModel';

export type WaveformRendererInput = {
    canvas: HTMLCanvasElement;
    width: number;
    height: number;
    devicePixelRatio: number;
    peaks: ArrayLike<number>;
    hasBuffer: boolean;
    beatWidth: number;
    warpState: WaveformWarpState;
    warpMap?: WarpMap | null;
    sourceDurationSeconds?: number;
};

type WaveformPeaksInput = {
    width: number;
    height: number;
    peaks: ArrayLike<number>;
    hasBuffer: boolean;
    beatWidth: number;
    warpMap?: WarpMap | null;
    sourceDurationSeconds?: number;
};

type WaveformGridInput = {
    width: number;
    height: number;
    beatWidth: number;
};

type WaveformMarkersInput = {
    width: number;
    height: number;
    beatWidth: number;
    warpState: WaveformWarpState;
};

const drawWaveformPlaceholder = (ctx: CanvasRenderingContext2D, width: number, height: number): void => {
    const middleY = height / 2;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    const numberOfBars = Math.floor(width / 3);
    for (let barIndex = 0; barIndex < numberOfBars; barIndex++) {
        const normalizedTime = barIndex / numberOfBars;
        const amplitude =
            Math.abs(Math.sin(normalizedTime * Math.PI * 8) * Math.cos(normalizedTime * Math.PI * 3)) * 0.6 + 0.05;
        const barHeight = amplitude * height * 0.4;
        ctx.fillRect(barIndex * 3, middleY - barHeight, 2, barHeight * 2);
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.15)';
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    ctx.textAlign = 'center';
    ctx.fillText('Audio clip — drop an audio file to load waveform', width / 2, middleY - height * 0.35);
};

const drawWaveformPeaks = (ctx: CanvasRenderingContext2D, input: WaveformPeaksInput): void => {
    const { width, height, peaks, hasBuffer, beatWidth, warpMap, sourceDurationSeconds } = input;
    const middleY = height / 2;
    if (!hasBuffer || peaks.length === 0) {
        drawWaveformPlaceholder(ctx, width, height);
        return;
    }
    const useWarp =
        warpMap !== null && warpMap !== undefined && sourceDurationSeconds !== undefined && sourceDurationSeconds > 0;
    const xForBin = (index: number): number =>
        useWarp ? warpedBeatAtSource(warpMap, (index / peaks.length) * sourceDurationSeconds) * beatWidth : index;
    ctx.fillStyle = 'rgba(90, 150, 115, 0.5)';
    ctx.beginPath();
    ctx.moveTo(xForBin(0), middleY);
    for (let peakIndex = 0; peakIndex < peaks.length; peakIndex++) {
        ctx.lineTo(xForBin(peakIndex), middleY - (peaks[peakIndex] ?? 0) * middleY * 0.9);
    }
    ctx.lineTo(xForBin(peaks.length - 1), middleY);
    for (let peakIndex = peaks.length - 1; peakIndex >= 0; peakIndex--) {
        ctx.lineTo(xForBin(peakIndex), middleY + (peaks[peakIndex] ?? 0) * middleY * 0.9);
    }
    ctx.closePath();
    ctx.fill();
};

const drawWaveformBeatGrid = (ctx: CanvasRenderingContext2D, input: WaveformGridInput): void => {
    for (let beatIndex = 0; beatIndex < input.width / input.beatWidth; beatIndex++) {
        const beatX = beatIndex * input.beatWidth;
        ctx.strokeStyle = beatIndex % 4 === 0 ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.03)';
        ctx.beginPath();
        ctx.moveTo(beatX, 0);
        ctx.lineTo(beatX, input.height);
        ctx.stroke();
    }
};

const drawWaveformWarpMarkers = (ctx: CanvasRenderingContext2D, input: WaveformMarkersInput): void => {
    if (!input.warpState.enabled) {
        return;
    }
    for (const marker of input.warpState.markers) {
        const markerX = marker.warpedBeat * input.beatWidth;
        if (markerX < 0 || markerX > input.width) {
            continue;
        }
        ctx.strokeStyle = 'rgba(176, 128, 48, 0.75)';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(markerX, 0);
        ctx.lineTo(markerX, input.height);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        ctx.fillStyle = 'rgba(176, 128, 48, 0.85)';
        ctx.beginPath();
        ctx.moveTo(markerX - 5, 0);
        ctx.lineTo(markerX + 5, 0);
        ctx.lineTo(markerX, 8);
        ctx.closePath();
        ctx.fill();
        ctx.font = canvasFont({ family: 'sans', sizePx: 9 });
        ctx.fillStyle = 'rgba(176, 128, 48, 0.7)';
        ctx.textAlign = 'center';
        ctx.fillText(marker.originalBeat.toFixed(1), markerX, input.height - 4);
    }
};

export const drawWaveform = (input: WaveformRendererInput): void => {
    const {
        canvas,
        width,
        height,
        devicePixelRatio,
        peaks,
        hasBuffer,
        beatWidth,
        warpState,
        warpMap,
        sourceDurationSeconds,
    } = input;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }
    canvas.width = width * devicePixelRatio;
    canvas.height = height * devicePixelRatio;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.scale(devicePixelRatio, devicePixelRatio);

    ctx.fillStyle = resolveToken('--color-bg-overlay', '#151515');
    ctx.fillRect(0, 0, width, height);
    const middleY = height / 2;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.beginPath();
    ctx.moveTo(0, middleY);
    ctx.lineTo(width, middleY);
    ctx.stroke();

    drawWaveformPeaks(ctx, { width, height, peaks, hasBuffer, beatWidth, warpMap, sourceDurationSeconds });
    drawWaveformBeatGrid(ctx, { width, height, beatWidth });
    drawWaveformWarpMarkers(ctx, { width, height, beatWidth, warpState });
};
