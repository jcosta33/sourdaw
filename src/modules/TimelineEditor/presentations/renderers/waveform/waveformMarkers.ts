import { canvasFont } from '#/utils/UI/canvasFont';

import { type WaveformLayout } from './waveformLayout';
import { type WaveformPalette } from './waveformPalette';
import { type WaveformFrame, type WaveformScene, xAtBeat } from './waveformScene';

const FLAG_HALF_WIDTH = 4.5;
const FLAG_HEIGHT = 6.5;
const LABEL_INSET = 5;
const LABEL_BASELINE_GAP = 5;
const LABEL_GAP = 4;
const SAME_BEAT = 1e-6;

type DrawMarkersInput = {
    ctx: CanvasRenderingContext2D;
    frame: WaveformFrame;
    layout: WaveformLayout;
    palette: WaveformPalette;
    scene: WaveformScene;
};

export function drawWarpMarkers({ ctx, frame, layout, palette, scene }: DrawMarkersInput): void {
    const { warpState, timeline, formatPosition } = scene;
    if (!warpState.enabled) {
        return;
    }

    const waveBottom = layout.waveTop + layout.waveHeight;
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    ctx.textAlign = 'left';

    let labelEnd = -Infinity;
    for (const marker of warpState.markers.toSorted((left, right) => left.warpedBeat - right.warpedBeat)) {
        const x = xAtBeat(frame, timeline.songBeatOfFileBeat(marker.warpedBeat));
        if (x > frame.width + FLAG_HALF_WIDTH) {
            continue;
        }

        ctx.fillStyle = palette.markerLine;
        ctx.fillRect(Math.round(x), layout.waveTop, 1, layout.waveHeight);
        ctx.fillStyle = palette.ink;
        ctx.beginPath();
        ctx.moveTo(x - FLAG_HALF_WIDTH, layout.waveTop);
        ctx.lineTo(x + FLAG_HALF_WIDTH, layout.waveTop);
        ctx.lineTo(x, layout.waveTop + FLAG_HEIGHT);
        ctx.closePath();
        ctx.fill();

        const labelX = x + LABEL_INSET;
        if (labelX < labelEnd) {
            continue;
        }
        let text = formatPosition(timeline.songBeatOfFileBeat(marker.originalBeat));
        if (Math.abs(marker.warpedBeat - marker.originalBeat) > SAME_BEAT) {
            text = `was ${text}`;
        }
        ctx.fillStyle = palette.label;
        ctx.fillText(text, labelX, waveBottom - LABEL_BASELINE_GAP);
        labelEnd = labelX + ctx.measureText(text).width + LABEL_GAP;
    }
}
