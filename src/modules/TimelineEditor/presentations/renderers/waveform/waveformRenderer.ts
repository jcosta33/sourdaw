import { BEATS_PER_BAR, resolveTimeLineWidth } from '../pianoRoll/gridRenderer';
import { drawBeatRuler } from '../pianoRoll/rulerRenderer';

import { drawGainStrip } from './waveformGainStrip';
import { resolveWaveformLayout, type WaveformLayout } from './waveformLayout';
import { drawWarpMarkers } from './waveformMarkers';
import { getWaveformPalette, type WaveformPalette } from './waveformPalette';
import { beatAtX, leftOffset, lineXAtBeat, type WaveformFrame, type WaveformScene, xAtBeat } from './waveformScene';
import { drawWave } from './waveformWave';

const FADE_LINE_WIDTH = 1.2;

export type WaveformRendererInput = {
    canvas: HTMLCanvasElement;
    frame: WaveformFrame;
    scene: WaveformScene;
};

type PaintInput = {
    ctx: CanvasRenderingContext2D;
    frame: WaveformFrame;
    layout: WaveformLayout;
    palette: WaveformPalette;
    scene: WaveformScene;
};

function drawGround({ ctx, frame, palette, scene }: PaintInput): void {
    ctx.fillStyle = palette.rowShaded;
    ctx.fillRect(0, 0, frame.width, frame.height);

    const clipWindow = scene.timeline.clipWindow;
    if (!clipWindow) {
        return;
    }
    const startX = lineXAtBeat(frame, clipWindow.startBeat);
    const endX = lineXAtBeat(frame, clipWindow.endBeat);
    ctx.fillStyle = palette.row;
    ctx.fillRect(startX, 0, endX - startX, frame.height);
}

function drawGrid({ ctx, frame, palette }: PaintInput, top: number, height: number): void {
    const lineWidth = resolveTimeLineWidth(frame.devicePixelRatio);
    const lastBeat = Math.ceil(beatAtX(frame, frame.width));
    for (let beat = Math.floor(frame.leftBeat); beat <= lastBeat; beat++) {
        ctx.fillStyle = beat % BEATS_PER_BAR === 0 ? palette.lineBar : palette.lineBeat;
        ctx.fillRect(lineXAtBeat(frame, beat), top, lineWidth, height);
    }
}

function drawFadeLines({ ctx, frame, layout, palette, scene }: PaintInput): void {
    const { clip, timeline } = scene;
    const clipWindow = timeline.clipWindow;
    if (!clip || !clipWindow) {
        return;
    }

    const fades = [
        {
            beats: clip.fadeInBeats,
            fromBeat: clipWindow.startBeat,
            fromGain: clip.fadeInStartGain ?? 0,
            toGain: clip.fadeInEndGain ?? 1,
        },
        {
            beats: clip.fadeOutBeats,
            fromBeat: clipWindow.endBeat - clip.fadeOutBeats,
            fromGain: clip.fadeOutStartGain ?? 1,
            toGain: clip.fadeOutEndGain ?? 0,
        },
    ];

    ctx.strokeStyle = palette.fade;
    ctx.lineWidth = FADE_LINE_WIDTH;
    for (const fade of fades) {
        if (!(fade.beats > 0)) {
            continue;
        }
        const fromX = xAtBeat(frame, fade.fromBeat);
        const toX = xAtBeat(frame, fade.fromBeat + fade.beats);
        for (const side of [-1, 1]) {
            ctx.beginPath();
            ctx.moveTo(fromX, layout.middle + side * fade.fromGain * layout.halfLevel);
            ctx.lineTo(toX, layout.middle + side * fade.toGain * layout.halfLevel);
            ctx.stroke();
        }
    }
}

function drawClipEdges({ ctx, frame, layout, palette, scene }: PaintInput): void {
    const clipWindow = scene.timeline.clipWindow;
    if (!clipWindow) {
        return;
    }
    const height = layout.height - layout.waveTop;
    ctx.fillStyle = palette.edge;
    const lineWidth = resolveTimeLineWidth(frame.devicePixelRatio);
    ctx.fillRect(lineXAtBeat(frame, clipWindow.startBeat), layout.waveTop, lineWidth, height);
    ctx.fillRect(lineXAtBeat(frame, clipWindow.endBeat) - lineWidth, layout.waveTop, lineWidth, height);
}

// The ruler draws in beat space, so the canvas is moved there for it.
function drawRuler({ ctx, frame }: PaintInput): void {
    const offset = leftOffset(frame);
    ctx.save();
    ctx.translate(-offset, 0);
    ctx.textAlign = 'left';
    drawBeatRuler({
        ctx,
        startPx: offset,
        widthPx: frame.width,
        beatWidth: frame.beatWidth,
        dpr: frame.devicePixelRatio,
    });
    ctx.restore();
}

// Assigning either dimension reallocates the backing store, so a scroll repaint leaves them alone.
export function prepareCanvas(
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    { frame }: { frame: Pick<WaveformFrame, 'width' | 'height' | 'devicePixelRatio'> }
): void {
    const { devicePixelRatio } = frame;
    const width = Math.round(frame.width * devicePixelRatio);
    const height = Math.round(frame.height * devicePixelRatio);
    if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        canvas.style.width = `${frame.width}px`;
        canvas.style.height = `${frame.height}px`;
    }
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    ctx.clearRect(0, 0, frame.width, frame.height);
}

export function drawWaveform(input: WaveformRendererInput): void {
    const { canvas, frame, scene } = input;
    const ctx = canvas.getContext('2d');
    if (!ctx || !(frame.width > 0) || !(frame.height > 0)) {
        return;
    }
    prepareCanvas(canvas, ctx, input);

    const layout = resolveWaveformLayout(frame.height);
    const palette = getWaveformPalette(scene.color);
    const paint: PaintInput = { ctx, frame, layout, palette, scene };

    drawGround(paint);
    drawGrid(paint, layout.waveTop, layout.waveHeight);
    drawWave(paint);
    ctx.fillStyle = palette.lineBeat;
    ctx.fillRect(0, Math.round(layout.middle), frame.width, 1);
    drawFadeLines(paint);
    drawWarpMarkers(paint);
    if (layout.gainTop !== null) {
        drawGainStrip({
            ...paint,
            top: layout.gainTop,
            drawGrid: (top, height) => drawGrid(paint, top, height),
        });
    }
    drawClipEdges(paint);
    drawRuler(paint);
}
