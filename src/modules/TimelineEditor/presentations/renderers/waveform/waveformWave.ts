import { createEnvelopeGain } from './waveformGain';
import { type WaveformLayout } from './waveformLayout';
import { type WaveformPalette } from './waveformPalette';
import { createPeakReader, type PeakReader, resolveSamplesPerBin } from './waveformPeaks';
import { beatAtX, type WaveformFrame, type WaveformScene, type WaveformSourceAudio, xAtBeat } from './waveformScene';

const COLUMN_WIDTH = 0.5;
const MIN_HALF_THICKNESS = 0.5;
/** A read that jumps further than this many nominal columns is a loop wrap, not one column's span. */
const MAX_SPAN_COLUMNS = 8;

type Level = { x: number; level: number };
type Column = Level | null;

type ColumnInput = {
    frame: WaveformFrame;
    audio: WaveformSourceAudio;
    peakAt: PeakReader;
    sourceSecondsAt: (beat: number) => number | null;
};

function readColumnPeak({ frame, audio, peakAt, sourceSecondsAt }: ColumnInput, x: number): number | null {
    const from = sourceSecondsAt(beatAtX(frame, x));
    if (from === null) {
        return null;
    }

    const nominalSamples = (audio.samplesPerBeat * COLUMN_WIDTH) / frame.beatWidth;
    const to = sourceSecondsAt(beatAtX(frame, x + COLUMN_WIDTH)) ?? from;
    const fromSample = from * audio.sampleRate;
    const furthestSample = fromSample + nominalSamples * MAX_SPAN_COLUMNS;
    const toSample = Math.max(fromSample, Math.min(to * audio.sampleRate, furthestSample));
    return peakAt(fromSample, toSample);
}

function buildColumns(input: ColumnInput): Column[] {
    const count = Math.ceil(input.frame.width / COLUMN_WIDTH);
    return Array.from({ length: count }, (_, index): Column => {
        const x = index * COLUMN_WIDTH;
        const level = readColumnPeak(input, x);
        if (level === null) {
            return null;
        }
        return { x, level };
    });
}

function splitRuns(columns: Column[]): Level[][] {
    const runs: Level[][] = [];
    let run: Level[] = [];
    for (const column of columns) {
        if (column) {
            run.push(column);
            continue;
        }
        if (run.length > 0) {
            runs.push(run);
            run = [];
        }
    }
    if (run.length > 0) {
        runs.push(run);
    }
    return runs;
}

function fillOutline(ctx: CanvasRenderingContext2D, columns: Column[], layout: WaveformLayout, color: string): void {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const run of splitRuns(columns)) {
        const points = run.flatMap(({ x, level }) => {
            const half = Math.min(layout.waveHeight / 2, Math.max(MIN_HALF_THICKNESS, level * layout.halfLevel));
            return [
                { x, half },
                { x: x + COLUMN_WIDTH, half },
            ];
        });
        ctx.moveTo(points[0]?.x ?? 0, layout.middle - (points[0]?.half ?? 0));
        for (const point of points) {
            ctx.lineTo(point.x, layout.middle - point.half);
        }
        for (const point of points.toReversed()) {
            ctx.lineTo(point.x, layout.middle + point.half);
        }
        ctx.closePath();
    }
    ctx.fill();
}

type DrawWaveInput = {
    ctx: CanvasRenderingContext2D;
    frame: WaveformFrame;
    layout: WaveformLayout;
    palette: WaveformPalette;
    scene: WaveformScene;
};

/** The recording dim, and over it inside the clip the same outline scaled by what is heard. */
export function drawWave({ ctx, frame, layout, palette, scene }: DrawWaveInput): void {
    const { audio, clip, timeline, envelope } = scene;
    const clipWindow = timeline.clipWindow;
    if (!audio || !clip || !clipWindow) {
        return;
    }

    const samplesPerHalfPixel = (audio.samplesPerBeat * COLUMN_WIDTH) / frame.beatWidth;
    const peakAt = createPeakReader({
        bufferId: audio.bufferId,
        lengthSamples: audio.lengthSamples,
        samplesPerBin: resolveSamplesPerBin(samplesPerHalfPixel),
    });
    const recorded = buildColumns({ frame, audio, peakAt, sourceSecondsAt: timeline.recordedSourceSecondsAt });

    const startX = xAtBeat(frame, clipWindow.startBeat);
    const endX = xAtBeat(frame, clipWindow.endBeat);
    const isInside = (column: Column): boolean => column !== null && column.x >= startX && column.x < endX;
    const outside = recorded.map((column) => (isInside(column) ? null : column));
    const inside = recorded.map((column) => (isInside(column) ? column : null));
    fillOutline(ctx, outside, layout, palette.dimOutside);
    fillOutline(ctx, inside, layout, palette.dimInside);

    const heard = buildColumns({ frame, audio, peakAt, sourceSecondsAt: timeline.heardSourceSecondsAt });
    const envelopeGainAt = createEnvelopeGain(envelope);
    const shaped = heard.map((column): Column => {
        if (!column) {
            return null;
        }
        const beat = beatAtX(frame, column.x);
        const gain = timeline.heardFadeGainAt(beat) * envelopeGainAt(beat - clip.startBeat);
        return { x: column.x, level: column.level * gain };
    });
    fillOutline(ctx, shaped, layout, palette.wave);
}
