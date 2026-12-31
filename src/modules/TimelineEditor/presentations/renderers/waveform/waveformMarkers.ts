import { canvasFont } from '#/utils/UI/canvasFont';

import { resolveTimeLineWidth } from '../pianoRoll/gridRenderer';

import { type WaveformLayout } from './waveformLayout';
import { type WaveformPalette } from './waveformPalette';
import { beatAtX, lineXAtBeat, type WaveformFrame, type WaveformScene, xAtBeat } from './waveformScene';

const FLAG_HALF_WIDTH = 4.5;
const FLAG_HEIGHT = 6.5;
const LABEL_INSET = 5;
const LABEL_BASELINE_GAP = 5;
const LABEL_GAP = 4;
const LABEL_ASCENT = 9;
const LABEL_HEIGHT = 12;
/** Wider than any label: how far off the view a marker still decides or shows one. */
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
    const lineWidth = resolveTimeLineWidth(frame.devicePixelRatio);

    const placed = timeline
        .placeMarkers(warpState.markers, beatAtX(frame, -LABEL_REACH), beatAtX(frame, frame.width + LABEL_REACH))
        .toSorted((left, right) => left.beat - right.beat);
    const markers = placed.filter((entry, index) => {
        const previous = placed[index - 1];
        return !previous || entry.beat - previous.beat > SAME_BEAT;
    });
    for (const [index, { beat, originalBeat }] of markers.entries()) {
        const x = xAtBeat(frame, beat);

        ctx.fillStyle = palette.markerLine;
        ctx.fillRect(lineXAtBeat(frame, beat), layout.waveTop, lineWidth, layout.waveHeight);
        ctx.fillStyle = palette.ink;
        ctx.beginPath();
        ctx.moveTo(x - FLAG_HALF_WIDTH, layout.waveTop);
        ctx.lineTo(x + FLAG_HALF_WIDTH, layout.waveTop);
        ctx.lineTo(x, layout.waveTop + FLAG_HEIGHT);
        ctx.closePath();
        ctx.fill();
        // A boosted wave can reach the flag, so it is outlined off it.
        ctx.strokeStyle = rowColorAt(beat, scene, palette);
        ctx.lineWidth = 1;
        ctx.stroke();

        const text = markerLabel(beat, originalBeat, formatPosition);
        if (text === null) {
            continue;
        }
        const labelX = x + LABEL_INSET;
        const textWidth = ctx.measureText(text).width;
        const groundX = labelX - 1;
        const nextLineX = findNextLineX(frame, markers[index + 1]?.beat, groundX, scene);
        if (labelX + textWidth + LABEL_GAP > nextLineX) {
            continue;
        }
        const baseline = waveBottom - LABEL_BASELINE_GAP;
        // The ground takes the colour under the text, which may be across a clip edge from the marker.
        ctx.fillStyle = rowColorAt(beatAtX(frame, labelX), scene, palette);
        ctx.fillRect(groundX, baseline - LABEL_ASCENT, textWidth + 2, LABEL_HEIGHT);
        ctx.fillStyle = palette.label;
        ctx.fillText(text, labelX, baseline);
    }
}

/** A moved marker says where it was. There is no way to write a position before the song's first beat. */
function markerLabel(beat: number, originalBeat: number, formatPosition: (beat: number) => string): string | null {
    const moved = Math.abs(beat - originalBeat) > SAME_BEAT;
    const written = moved ? originalBeat : beat;
    if (written < -SAME_BEAT) {
        return null;
    }
    // Rounding can leave the first beat a hair below zero.
    const position = formatPosition(Math.max(0, written));
    return moved ? `was ${position}` : position;
}

/** The closest line a label must stop before: the next marker, or a clip edge its ground would cover. */
function findNextLineX(
    frame: WaveformFrame,
    nextMarkerBeat: number | undefined,
    groundX: number,
    scene: WaveformScene
): number {
    let nearestX = Infinity;
    if (nextMarkerBeat !== undefined) {
        nearestX = xAtBeat(frame, nextMarkerBeat);
    }

    const clipWindow = scene.timeline.clipWindow;
    if (!clipWindow) {
        return nearestX;
    }
    for (const edgeBeat of [clipWindow.startBeat, clipWindow.endBeat]) {
        const edgeX = xAtBeat(frame, edgeBeat);
        if (edgeX >= groundX) {
            nearestX = Math.min(nearestX, edgeX);
        }
    }
    return nearestX;
}

function rowColorAt(beat: number, scene: WaveformScene, palette: WaveformPalette): string {
    const clipWindow = scene.timeline.clipWindow;
    if (clipWindow && beat >= clipWindow.startBeat && beat < clipWindow.endBeat) {
        return palette.row;
    }
    return palette.rowShaded;
}
