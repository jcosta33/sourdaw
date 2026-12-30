import { envelopeDbAt, isEnvelopeShaping, playedGainDb } from './waveformGain';
import { GAIN_STRIP_HEIGHT, PIXELS_PER_DB, ZERO_DB_OFFSET } from './waveformLayout';
import { type WaveformPalette } from './waveformPalette';
import { lineXAtBeat, type WaveformFrame, type WaveformScene, xAtBeat } from './waveformScene';

const ENVELOPE_LINE_WIDTH = 1.5;
const POINT_RADIUS = 3.5;

type GainStripInput = {
    ctx: CanvasRenderingContext2D;
    frame: WaveformFrame;
    palette: WaveformPalette;
    scene: WaveformScene;
    top: number;
};

/** May lie outside the strip. */
function yAtDb(top: number, db: number): number {
    return top + ZERO_DB_OFFSET - db * PIXELS_PER_DB;
}

function withinStrip(top: number, y: number): number {
    return Math.max(top, Math.min(top + GAIN_STRIP_HEIGHT, y));
}

type CurvePoint = { x: number; y: number };

/** The curve with every y held in the strip, bending where a segment truly crosses an edge of it. */
function heldInStrip(top: number, curve: readonly CurvePoint[]): CurvePoint[] {
    return curve.flatMap((to, index) => {
        const from = curve[index - 1] ?? to;
        const crossings = [top, top + GAIN_STRIP_HEIGHT]
            .filter((edge) => (from.y - edge) * (to.y - edge) < 0)
            .toSorted((left, right) => Math.abs(left - from.y) - Math.abs(right - from.y))
            .map((edge) => ({ x: from.x + ((edge - from.y) / (to.y - from.y)) * (to.x - from.x), y: edge }));
        return [...crossings, { x: to.x, y: withinStrip(top, to.y) }];
    });
}

function strokeFlatLine({ ctx, frame, palette, scene, top }: GainStripInput): void {
    const clipWindow = scene.timeline.clipWindow;
    if (!clipWindow) {
        return;
    }
    ctx.strokeStyle = palette.dimInside;
    ctx.lineWidth = ENVELOPE_LINE_WIDTH;
    ctx.beginPath();
    ctx.moveTo(xAtBeat(frame, clipWindow.startBeat), yAtDb(top, 0));
    ctx.lineTo(xAtBeat(frame, clipWindow.endBeat), yAtDb(top, 0));
    ctx.stroke();
}

function drawEnvelope(input: GainStripInput): void {
    const { ctx, frame, palette, scene, top } = input;
    const { envelope } = scene;
    const clipWindow = scene.timeline.clipWindow;
    if (!clipWindow || !isEnvelopeShaping(envelope)) {
        strokeFlatLine(input);
        return;
    }

    const duration = clipWindow.endBeat - clipWindow.startBeat;
    const placed = (offset: number, db: number): CurvePoint => ({
        x: xAtBeat(frame, clipWindow.startBeat + offset),
        y: yAtDb(top, db),
    });
    const points = envelope.points.filter((point) => point.beatOffset >= 0 && point.beatOffset <= duration);
    const curve = heldInStrip(top, [
        placed(0, envelopeDbAt(envelope, 0)),
        ...points.map((point) => placed(point.beatOffset, playedGainDb(point.gainDb))),
        placed(duration, envelopeDbAt(envelope, duration)),
    ]);
    const trace = (): void => {
        ctx.moveTo(curve[0]?.x ?? 0, curve[0]?.y ?? 0);
        for (const point of curve) {
            ctx.lineTo(point.x, point.y);
        }
    };

    ctx.fillStyle = palette.envelopeArea;
    ctx.beginPath();
    trace();
    ctx.lineTo(xAtBeat(frame, clipWindow.endBeat), top + GAIN_STRIP_HEIGHT);
    ctx.lineTo(xAtBeat(frame, clipWindow.startBeat), top + GAIN_STRIP_HEIGHT);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = palette.wave;
    ctx.lineWidth = ENVELOPE_LINE_WIDTH;
    ctx.beginPath();
    trace();
    ctx.stroke();

    ctx.fillStyle = palette.wave;
    for (const point of points) {
        const at = placed(point.beatOffset, point.gainDb);
        ctx.beginPath();
        ctx.arc(at.x, withinStrip(top, at.y), POINT_RADIUS, 0, Math.PI * 2);
        ctx.fill();
    }
}

type DrawGainStripInput = GainStripInput & {
    drawGrid: (top: number, height: number) => void;
};

export function drawGainStrip(input: DrawGainStripInput): void {
    const { ctx, frame, palette, scene, top, drawGrid } = input;
    const clipWindow = scene.timeline.clipWindow;

    ctx.fillStyle = palette.rowShaded;
    ctx.fillRect(0, top, frame.width, GAIN_STRIP_HEIGHT);
    if (clipWindow) {
        const startX = lineXAtBeat(frame, clipWindow.startBeat);
        const endX = lineXAtBeat(frame, clipWindow.endBeat);
        ctx.fillStyle = palette.lane;
        ctx.fillRect(startX, top, endX - startX, GAIN_STRIP_HEIGHT);
    }
    ctx.fillStyle = palette.gap;
    ctx.fillRect(0, top, frame.width, 1);
    drawGrid(top + 1, GAIN_STRIP_HEIGHT - 1);
    ctx.fillStyle = palette.lineBeat;
    ctx.fillRect(0, yAtDb(top, 0), frame.width, 1);

    drawEnvelope(input);
}
