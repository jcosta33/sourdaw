import { type NoteBlob } from '#/modules/Knead/stores';

import { RULER_HEIGHT, TOTAL_ROWS } from '../../helpers/pianoRollConstants';
import { type KneadBeatAxis, type KneadBeatCell, resolveKneadBeatCells } from '../../views/ClipView/knead/kneadBeatAxis';
import { type KneadView } from '../../views/ClipView/knead/kneadEditorModel';
import { BEATS_PER_BAR, resolveTimeLineWidth, toDevicePixel } from '../pianoRoll/gridRenderer';
import { drawBeatRuler } from '../pianoRoll/rulerRenderer';
import { prepareCanvas } from '../waveform/waveformRenderer';

import { type KneadScale, drawKneadNote, isShadedKneadPitch } from './kneadNotePaint';
import { type KneadPalette, getKneadPalette } from './kneadPalette';
import { drawKneadStrip, drawKneadStripGround } from './kneadStripPaint';

export type KneadScene = {
    view: KneadView;
    blobs: readonly NoteBlob[];
    /** Without them only the grounds and the ruler are painted. */
    showsNotes: boolean;
    color: string;
    scale: KneadScale;
    beatAxis: KneadBeatAxis | null;
    devicePixelRatio: number;
};

type ScenePaint = {
    ctx: CanvasRenderingContext2D;
    scene: KneadScene;
    palette: KneadPalette;
    beatCells: readonly KneadBeatCell[];
};

/** The row lines' width: the theme's, but never under one device pixel. */
function resolveRowLineWidth(token: string, devicePixelRatio: number): number {
    const parsed = parseFloat(token);
    const width = Number.isFinite(parsed) ? parsed : 1;
    return Math.max(1, Math.round(width * devicePixelRatio)) / devicePixelRatio;
}

function drawRows({ ctx, scene, palette }: ScenePaint): void {
    const { view, scale, devicePixelRatio } = scene;
    const { tokens } = palette;
    const lineWidth = resolveRowLineWidth(tokens.fineLineWidth, devicePixelRatio);
    const firstRow = Math.max(0, Math.floor(view.scrollTop / view.rowHeight));
    for (let row = firstRow; row < TOTAL_ROWS; row++) {
        const y = RULER_HEIGHT + row * view.rowHeight - view.scrollTop;
        if (y > view.height) {
            break;
        }
        if (isShadedKneadPitch(TOTAL_ROWS - 1 - row, scale)) {
            ctx.fillStyle = tokens.rowShaded;
            ctx.fillRect(0, y, view.width, view.rowHeight);
        }
        ctx.fillStyle = tokens.lineRow;
        ctx.fillRect(0, toDevicePixel(y + view.rowHeight - lineWidth, devicePixelRatio), view.width, lineWidth);
    }
}

function drawGround({ ctx, scene, palette }: ScenePaint): void {
    ctx.fillStyle = palette.tokens.row;
    ctx.fillRect(0, 0, scene.view.width, scene.view.height);
}

function drawTimeLines({ ctx, scene, palette, beatCells }: ScenePaint): void {
    const { view, devicePixelRatio } = scene;
    const { tokens } = palette;
    const snapWidth = resolveRowLineWidth(tokens.fineLineWidth, devicePixelRatio);
    const lineWidth = resolveTimeLineWidth(devicePixelRatio);

    for (const cell of beatCells) {
        ctx.fillStyle = tokens.lineSnap;
        for (const x of cell.snapXs) {
            ctx.fillRect(toDevicePixel(x, devicePixelRatio), 0, snapWidth, view.height);
        }
        if (cell.lowBeat === cell.beat) {
            ctx.fillStyle = cell.beat % BEATS_PER_BAR === 0 ? tokens.lineBar : tokens.lineBeat;
            ctx.fillRect(toDevicePixel(cell.fromX, devicePixelRatio), 0, lineWidth, view.height);
        }
    }
}

function drawNotesAndLines(paint: ScenePaint): void {
    const { ctx, scene, palette, beatCells } = paint;
    const { view, blobs, scale, devicePixelRatio } = scene;

    drawRows(paint);
    drawTimeLines(paint);
    for (const blob of blobs) {
        drawKneadNote({ ctx, view, palette, scale }, blob);
    }
    drawKneadStrip({ ctx, view, palette, scale, beatCells, devicePixelRatio }, blobs);
}

type RulerStretch = {
    /** Where beat zero would fall if every beat were as wide as these. */
    originX: number;
    beatWidth: number;
    fromX: number;
    toX: number;
    startBeat: number;
    beats: number;
};

function drawRulerStretch({ ctx, scene }: ScenePaint, stretch: RulerStretch): void {
    const { devicePixelRatio } = scene;
    const origin = toDevicePixel(stretch.originX, devicePixelRatio);
    ctx.save();
    ctx.beginPath();
    ctx.rect(stretch.fromX, 0, stretch.toX - stretch.fromX, RULER_HEIGHT);
    ctx.clip();
    ctx.translate(origin, 0);
    drawBeatRuler({
        ctx,
        startPx: stretch.startBeat * stretch.beatWidth,
        widthPx: stretch.beats * stretch.beatWidth,
        beatWidth: stretch.beatWidth,
        dpr: devicePixelRatio,
    });
    ctx.restore();
}

/** Even beats take one ruler; beats of different widths take one each. */
function resolveRulerStretches(cells: readonly KneadBeatCell[]): RulerStretch[] {
    const stretches = cells
        .filter((cell) => cell.toX > cell.fromX)
        .map((cell) => ({
            originX: cell.fromX - cell.lowBeat * cell.beatWidth,
            beatWidth: cell.beatWidth,
            fromX: cell.fromX,
            toX: cell.toX,
            startBeat: cell.beat,
            beats: 1,
        }));
    const first = stretches[0];
    const last = stretches.at(-1);
    if (!first || !last) {
        return [];
    }
    const isEven = stretches.every(
        (stretch) =>
            Math.abs(stretch.beatWidth - first.beatWidth) < 0.01 && Math.abs(stretch.originX - first.originX) < 0.5
    );
    if (!isEven) {
        return stretches;
    }
    return [{ ...first, toX: last.toX, beats: last.startBeat - first.startBeat + 1 }];
}

function drawRuler(paint: ScenePaint): void {
    const { ctx, scene, palette, beatCells } = paint;
    ctx.fillStyle = palette.tokens.ruler;
    ctx.fillRect(0, 0, scene.view.width, toDevicePixel(RULER_HEIGHT, scene.devicePixelRatio));
    ctx.textAlign = 'left';
    for (const stretch of resolveRulerStretches(beatCells)) {
        drawRulerStretch(paint, stretch);
    }
}

export function drawKneadCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, scene: KneadScene): void {
    const { view, devicePixelRatio } = scene;
    if (view.width <= 0 || view.height <= 0) {
        return;
    }
    prepareCanvas(canvas, ctx, { frame: { width: view.width, height: view.height, devicePixelRatio } });
    const palette = getKneadPalette(scene.color);
    const beatCells = resolveKneadBeatCells(scene.beatAxis, view);
    const paint: ScenePaint = { ctx, scene, palette, beatCells };

    drawGround(paint);
    if (scene.showsNotes) {
        drawNotesAndLines(paint);
    } else {
        drawKneadStripGround({ ctx, view, palette });
    }
    drawRuler(paint);
}
