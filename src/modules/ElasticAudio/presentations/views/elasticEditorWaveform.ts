import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { resolveWarpMap, warpedBeatAtSource, type WarpMap } from '#/utils/audioWarpMap';
import { resolveToken } from '#/utils/UI/resolveToken';

import {
    backingPixelRatio,
    paintWaveformCanvas,
    sameWaveformDrawing,
    visibleBinRange,
    visibleMarkers,
    type WaveformDrawing,
} from '../renderers/elasticWaveformDrawing';

import { type WarpStateView } from './elasticEditorPanelModel';

import type { resolveAudibleSourceSpans } from '../../useCases/elasticAudio/resolveAudibleSourceSpans';

type AudibleSpans = ReturnType<typeof resolveAudibleSourceSpans>;

export type DrawArgs = {
    canvasRef: { current: HTMLCanvasElement | null };
    containerRef: { current: HTMLDivElement | null };
    previousDrawingRef: { current: WaveformDrawing | null };
    beatWidth: number;
    warpState: WarpStateView;
    clipAudioBufferId: string | null;
    audibleSpans: AudibleSpans;
    tempo: number;
    projectBaseTempo: number;
    scrollKey: string;
    scrolledToWindowRef: { current: string | null };
    viewScrollLeft: number;
};

function syncCanvasSize(
    canvas: HTMLCanvasElement,
    layout: { width: number; height: number; backingWidth: number; backingHeight: number }
): void {
    if (canvas.width !== layout.backingWidth) {
        canvas.width = layout.backingWidth;
    }
    if (canvas.height !== layout.backingHeight) {
        canvas.height = layout.backingHeight;
    }
    canvas.style.width = `${layout.width}px`;
    canvas.style.height = `${layout.height}px`;
}

function buildWaveformDrawing(input: {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    container: HTMLDivElement;
    beatWidth: number;
    warpState: WarpStateView;
    clipAudioBufferId: string | null;
    audibleSpans: AudibleSpans;
    tempo: number;
    projectBaseTempo: number;
    viewScrollLeft: number;
}): {
    drawing: WaveformDrawing;
    windows: { startX: number; endX: number }[];
    peaks: Float32Array | null;
    warpMap: WarpMap | null;
} {
    const {
        canvas,
        ctx,
        container,
        beatWidth,
        warpState,
        clipAudioBufferId,
        audibleSpans,
        tempo,
        projectBaseTempo,
        viewScrollLeft,
    } = input;
    // Markers and peaks share the source tempo captured for this clip and buffer. Live project tempo
    // changes only the playback projection, never this saved marker coordinate frame.
    const sourceSeconds = clipAudioBufferId ? (audioBufferCache.get(clipAudioBufferId)?.duration ?? 0) : 0;
    const sourceBeats = (sourceSeconds * tempo) / 60;
    const warpMap = resolveWarpMap(warpState, projectBaseTempo);
    const warpedEndBeats =
        warpMap && sourceSeconds > 0 ? Math.max(0, warpedBeatAtSource(warpMap, sourceSeconds)) + 8 : 0;
    const lastWindowEndBeats = audibleSpans.reduce((max, span) => Math.max(max, span.endBeats), 0);
    // The source and the audible windows set the extent, so the canvas keeps its size when Detect adds
    // markers: growing the backing store inside the commit frame re-layouts, repaints and re-commits it.
    const contentBeats = Math.max(
        64,
        sourceBeats + 8,
        warpedEndBeats,
        lastWindowEndBeats + 8,
        warpState.markers.reduce((max, m) => Math.max(max, m.warpedBeat, m.originalBeat), 0) + 8
    );
    const width = Math.max(container.clientWidth, contentBeats * beatWidth);
    const height = Math.max(120, container.clientHeight);
    const dpr = backingPixelRatio(window.devicePixelRatio || 1, width, height);
    const backingWidth = Math.floor(width * dpr);
    const backingHeight = Math.floor(height * dpr);
    const background = resolveToken('--color-bg-overlay', '#151515');
    const windows = audibleSpans.map((span) => ({
        startX: span.startBeats * beatWidth,
        endX: span.endBeats * beatWidth,
    }));
    const windowsKey = windows.map((window) => `${window.startX}:${window.endX}`).join('|');
    const sourceBins = Math.max(1, Math.floor(sourceBeats * beatWidth));
    // Peak arrays are retained unchanged by audioBufferCache; publishing/replacing or
    // removing a source invalidates its waveform cache. A new peak identity must redraw.
    const peaks = clipAudioBufferId ? audioBufferCache.getWaveformPeaks(clipAudioBufferId, sourceBins) : null;
    const drawing: WaveformDrawing = {
        canvas,
        context: ctx,
        peaks,
        sourceId: clipAudioBufferId,
        width,
        height,
        backingWidth,
        backingHeight,
        containerWidth: container.clientWidth,
        dpr,
        beatWidth,
        scrollLeft: viewScrollLeft,
        windowsKey,
        background,
        cssWidth: canvas.style.width,
        cssHeight: canvas.style.height,
        markers: warpState.markers,
        warpEnabled: warpState.enabled,
        warpReferenceTempo: warpMap?.referenceTempo ?? null,
        sourceSeconds,
        strokeStyle: ctx.strokeStyle,
    };
    return { drawing, windows, peaks, warpMap };
}

export function drawWaveform(args: DrawArgs): void {
    const canvas = args.canvasRef.current;
    const container = args.containerRef.current;
    if (!canvas || !container) {
        return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }
    const { drawing, windows, peaks, warpMap } = buildWaveformDrawing({
        canvas,
        ctx,
        container,
        beatWidth: args.beatWidth,
        warpState: args.warpState,
        clipAudioBufferId: args.clipAudioBufferId,
        audibleSpans: args.audibleSpans,
        tempo: args.tempo,
        projectBaseTempo: args.projectBaseTempo,
        viewScrollLeft: args.viewScrollLeft,
    });
    if (sameWaveformDrawing(args.previousDrawingRef.current, drawing)) {
        return;
    }
    args.previousDrawingRef.current = null;
    syncCanvasSize(canvas, drawing);
    ctx.setTransform(drawing.dpr, 0, 0, drawing.dpr, 0, 0);
    if (args.scrolledToWindowRef.current !== args.scrollKey) {
        args.scrolledToWindowRef.current = args.scrollKey;
        container.scrollLeft = windows[0]?.startX ?? 0;
    }
    // Only the bins in view are stroked, so a scroll redraw costs the viewport, not the source length.
    const binRange = visibleBinRange(
        container.scrollLeft,
        container.clientWidth,
        peaks?.length ?? 0,
        warpMap ? { map: warpMap, sourceSeconds: drawing.sourceSeconds, beatWidth: args.beatWidth } : null
    );
    const markers = visibleMarkers(args.warpState.markers, args.beatWidth, container.scrollLeft, container.clientWidth);
    paintWaveformCanvas({
        ctx,
        background: drawing.background,
        width: drawing.width,
        height: drawing.height,
        beatWidth: args.beatWidth,
        peaks,
        binRange,
        windows,
        markers,
        warpMap,
        sourceSeconds: drawing.sourceSeconds,
    });
    args.previousDrawingRef.current = {
        ...drawing,
        cssWidth: canvas.style.width,
        cssHeight: canvas.style.height,
        markers: structuredClone(args.warpState.markers),
        strokeStyle: ctx.strokeStyle,
    };
}
