import { canvasFont } from '#/utils/UI/canvasFont';

import { type WaveformLayout } from './waveformLayout';
import { type WaveformPalette } from './waveformPalette';
import { beatAtX, type WaveformFrame, type WaveformScene, xAtBeat } from './waveformScene';

const FLAG_HALF_WIDTH = 4.5;
const FLAG_HEIGHT = 6.5;
const LABEL_INSET = 5;
const LABEL_BASELINE_GAP = 5;
const LABEL_GAP = 4;
const LABEL_ASCENT = 9;
const LABEL_HEIGHT = 12;
/** How far left of the view a marker can stand and still reach into it with its label. */
const LABEL_REACH = 120;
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

    const placed = timeline.placeMarkers(
        warpState.markers,
        beatAtX(frame, -LABEL_REACH),
        beatAtX(frame, frame.width + FLAG_HALF_WIDTH)
    );
    let labelEnd = -Infinity;
    for (const { beat, originalBeat } of placed.toSorted((left, right) => left.beat - right.beat)) {
        const x = xAtBeat(frame, beat);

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
        let text = formatPosition(beat);
        if (Math.abs(beat - originalBeat) > SAME_BEAT) {
            text = `was ${formatPosition(originalBeat)}`;
        }
        const textWidth = ctx.measureText(text).width;
        const baseline = waveBottom - LABEL_BASELINE_GAP;
        ctx.fillStyle = rowColorAt(beat, scene, palette);
        ctx.fillRect(labelX - 1, baseline - LABEL_ASCENT, textWidth + 2, LABEL_HEIGHT);
        ctx.fillStyle = palette.label;
        ctx.fillText(text, labelX, baseline);
        labelEnd = labelX + textWidth + LABEL_GAP;
    }
}

function rowColorAt(beat: number, scene: WaveformScene, palette: WaveformPalette): string {
    const clipWindow = scene.timeline.clipWindow;
    if (clipWindow && beat >= clipWindow.startBeat && beat < clipWindow.endBeat) {
        return palette.row;
    }
    return palette.rowShaded;
}
