import {
    type GrainLane,
    type HitLane,
    type NotesLane,
    PICTURE_BEATS,
    type PicturePoints,
    type ScatterLane,
    type SwellLane,
    type TemplatePictureLane,
    type VoiceLane,
} from './templatePictureLanes';

type PictureSize = { width: number; height: number };

type PictureMark = {
    paint: 'fill' | 'stroke';
    d: string;
    opacity: number;
    strokeWidth: number;
};

type LaneArea = { top: number; height: number; x: (beat: number) => number };

const MARGIN_X = 12;
const MARGIN_Y = 14;

const round = (value: number): number => Math.round(value * 100) / 100;

const beatToX =
    ({ width }: PictureSize) =>
    (beat: number): number =>
        MARGIN_X + ((width - 2 * MARGIN_X) * beat) / PICTURE_BEATS;

/** The same seed gives the same picture every time. */
const seededRandom = (seed: number): (() => number) => {
    let state = seed;
    return () => {
        state = (state * 16807) % 2147483647;
        return state / 2147483647;
    };
};

const upright = (x: number, middle: number, half: number): string =>
    `M${round(x)} ${round(middle - half)}V${round(middle + half)}`;

function drawHits(lane: HitLane, { top, height, x }: LaneArea): PictureMark[] {
    const d = lane.at
        .map((beat) => `M${round(x(beat))} ${round(top)}h${lane.width}v${round(height)}h-${lane.width}z`)
        .join('');
    return [{ paint: 'fill', d, opacity: lane.opacity, strokeWidth: 0 }];
}

function drawNotes(lane: NotesLane, { top, height, x }: LaneArea): PictureMark[] {
    const pitches = lane.notes.map(([, , pitch]) => pitch);
    const low = Math.min(...pitches);
    const high = Math.max(...pitches);
    const thickness = Math.min(lane.thickness, height);

    const d = lane.notes
        .map(([start, length, pitch]) => {
            let drop = 0.5;
            if (high !== low) {
                drop = (high - pitch) / (high - low);
            }
            const y = top + thickness / 2 + (height - thickness) * drop;
            const end = Math.max(x(start) + 1.5, x(start + length) - 2);
            return `M${round(x(start))} ${round(y)}H${round(end)}`;
        })
        .join('');
    return [{ paint: 'stroke', d, opacity: lane.opacity, strokeWidth: thickness }];
}

function drawVoice(lane: VoiceLane, { top, height, x }: LaneArea): PictureMark[] {
    const random = seededRandom(lane.seed);
    const middle = top + height / 2;
    const strokes: string[] = [];

    for (const [start, end, level] of lane.phrases) {
        const from = x(start);
        const to = x(end);
        for (let position = from; position < to - 1; position += 3) {
            const along = (position - from) / (to - from);
            const shape = Math.sin(Math.PI * Math.min(1, along * 1.02)) ** 0.55;
            const reach = (height / 2) * shape * level * (0.42 + 0.58 * random());
            strokes.push(upright(position, middle, Math.max(0.7, reach)));
        }
    }
    return [{ paint: 'stroke', d: strokes.join(''), opacity: lane.opacity, strokeWidth: 1.3 }];
}

function levelAt(points: PicturePoints, beat: number): number {
    let [start, from] = points[0];
    for (const [end, to] of points.slice(1)) {
        if (beat <= end) {
            const along = Math.min(1, Math.max(0, (beat - start) / (end - start)));
            return from + (to - from) * along * along * (3 - 2 * along);
        }
        start = end;
        from = to;
    }
    return from;
}

const polyline = (points: readonly (readonly [number, number])[]): string =>
    points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${round(x)} ${round(y)}`).join('');

/** Nested lines, louder where the held sound rises. */
function drawSwell(lane: SwellLane, { top, height, x }: LaneArea): PictureMark[] {
    return Array.from({ length: lane.lines }, (_, index) => {
        const line = index + 1;
        const share = line / lane.lines;
        const points = Array.from({ length: PICTURE_BEATS * 5 + 1 }, (__, step): [number, number] => {
            const beat = step / 5;
            const wave = Math.sin(beat * 1.55 + lane.phase + line * 0.38);
            const level = levelAt(lane.points, beat) * share + lane.ripple * wave * share;
            return [x(beat), top + height - height * level];
        });
        const opacity = round(lane.opacity * (0.32 + 0.68 * share));
        return { paint: 'stroke', d: polyline(points), opacity, strokeWidth: 1.2 };
    });
}

function drawPump({ top, height, x }: LaneArea): PictureMark[] {
    return [0.25, 0.5, 0.75, 1].map((share) => {
        const d = Array.from({ length: PICTURE_BEATS }, (_, beat) =>
            Array.from({ length: 11 }, (__, step): [number, number] => {
                const along = step / 10;
                const level = (1 - Math.exp(-3.2 * along)) * share;
                return [x(beat + Math.min(along, 0.999)), top + height - height * level];
            })
        );
        return { paint: 'stroke', d: polyline(d.flat()), opacity: round(0.25 + 0.6 * share), strokeWidth: 1.2 };
    });
}

function drawScatter(lane: ScatterLane, { top, height, x }: LaneArea): PictureMark[] {
    const random = seededRandom(lane.seed);
    const d = Array.from({ length: 46 }, () => {
        const left = x(random() * 7.9);
        const y = top + random() * height;
        return `M${round(left)} ${round(y)}h1.3`;
    }).join('');
    return [{ paint: 'stroke', d, opacity: 0.55, strokeWidth: 1.3 }];
}

function drawGrain(lane: GrainLane, { top, height, x }: LaneArea): PictureMark[] {
    const random = seededRandom(lane.seed);
    const middle = top + height / 2;
    const strokes: string[] = [];

    for (let position = x(0); position < x(7.95); position += lane.step) {
        strokes.push(upright(position, middle, lane.least + random() * lane.spread));
    }
    return [{ paint: 'stroke', d: strokes.join(''), opacity: lane.opacity, strokeWidth: 1 }];
}

function drawLane(lane: TemplatePictureLane, area: LaneArea): PictureMark[] {
    switch (lane.kind) {
        case 'hit':
            return drawHits(lane, area);
        case 'notes':
            return drawNotes(lane, area);
        case 'voice':
            return drawVoice(lane, area);
        case 'swell':
            return drawSwell(lane, area);
        case 'pump':
            return drawPump(area);
        case 'scatter':
            return drawScatter(lane, area);
        case 'grain':
            return drawGrain(lane, area);
    }
}

/** A demo has so many tracks that the usual air between lanes would leave none for the lanes. */
function laneGap(laneCount: number): number {
    if (laneCount > 20) {
        return 1;
    }
    if (laneCount > 9) {
        return 4;
    }
    return 6;
}

/** Thin lines at beats 2, 4 and 6; none on the first beat. */
export function drawBeatLines(size: PictureSize): string {
    const x = beatToX(size);
    return [2, 4, 6].map((beat) => `M${round(x(beat))} 0V${size.height}`).join('');
}

/** One lane under the other, in track order, each as tall as its size allows. */
export function drawTemplatePicture(
    lanes: readonly TemplatePictureLane[],
    size: PictureSize
): (PictureMark & { id: string })[] {
    const x = beatToX(size);
    const gap = laneGap(lanes.length);
    const totalSize = lanes.reduce((sum, lane) => sum + lane.size, 0);
    const scale = (size.height - 2 * MARGIN_Y - gap * (lanes.length - 1)) / totalSize;

    let top = MARGIN_Y;
    const marks: (PictureMark & { id: string })[] = [];
    for (const lane of lanes) {
        const height = lane.size * scale;
        for (const [line, mark] of drawLane(lane, { top, height, x }).entries()) {
            marks.push({ ...mark, id: `${lane.track} ${line}` });
        }
        top += height + gap;
    }
    return marks;
}
