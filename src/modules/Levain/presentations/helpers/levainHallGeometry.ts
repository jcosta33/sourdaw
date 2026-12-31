import { formatMidiNoteName } from '#/utils/noteNames';

import {
    buildLevainHallBlocks,
    type LevainHallBlockSpec,
    type LevainHallBlocksInput,
    type LevainHallChoice,
    type LevainHallSeatSpec,
} from './levainHallBlocks';

const MAX_OUTER_RADIUS = 341;
/** Room beside the arcs for the key labels. */
const SIDE_ROOM = 26;
const MAX_ROW = 18;
const SEAT_GAP = 2.5;
const EDGE_LINE = 1.5;
const RESTING_LINE = 4;
const FULL_LIGHT = 0.7;
/** How far above the outer arc the drawing starts, and how far below the base line it ends. */
const TOP_ROOM = 30;
const FOOT_ROOM = 29;

type HallMetrics = {
    /** Depth kept in front of a block for its name. */
    chosenAisle: number;
    restingAisle: number;
    takeGap: number;
    layerGap: number;
    /** Radius of the empty middle that must stay free. */
    middle: number;
    /** Extra height above the arcs, for a readout that no longer fits in the middle. */
    lift: number;
};

const ROOMY: HallMetrics = { chosenAisle: 19, restingAisle: 19, takeGap: 2, layerGap: 4, middle: 108, lift: 0 };
/** A narrow hall names only the lit block and reads out above the arcs. */
const COMPACT: HallMetrics = { chosenAisle: 19, restingAisle: 6, takeGap: 1, layerGap: 2, middle: 24, lift: 60 };
const MIN_ROOMY_ROW = 5;
const MIN_COMPACT_ROW = 2;

export type LevainHallSeat = {
    id: string;
    /** The whole seat, for pointing at and for its light. */
    area: string;
    /** The front edge of a seat in the lit block, or the line a resting seat is drawn as. */
    line: string;
    light: number;
    label: string;
    /** Where the seat starts across the hall's keys, 0 at the lowest. */
    start: number;
    anchor: { x: number; y: number };
};

export type LevainHallBlock = {
    type: LevainHallBlockSpec['type'];
    name: string;
    chosen: boolean;
    area: string;
    /** The arc the name runs along; a narrow hall leaves resting blocks unnamed. */
    namePath: string | null;
    seats: LevainHallSeat[];
};

export type LevainHallText = { x: number; y: number; text: string; anchor: 'start' | 'middle' | 'end' };

export type LevainHallPicture = {
    width: number;
    height: number;
    axis: string;
    blocks: LevainHallBlock[];
    keyLabels: (LevainHallText & { tick: string | null })[];
    loudnessWords: LevainHallText[];
    choice: LevainHallChoice & { x: number; nameY: number; detailY: number };
};

export type LevainHallInput = LevainHallBlocksInput & { width: number };

type Frame = { centre: number; base: number; lowKey: number; highKey: number };

function point(frame: Frame, key: number, radius: number): { x: number; y: number } {
    const angle = Math.PI * (1 - (key - frame.lowKey) / (frame.highKey - frame.lowKey));
    return { x: frame.centre + radius * Math.cos(angle), y: frame.base - radius * Math.sin(angle) };
}

function coordinates(frame: Frame, key: number, radius: number): string {
    const { x, y } = point(frame, key, radius);
    return `${x.toFixed(2)} ${y.toFixed(2)}`;
}

// A ring sector over the keys [from, to), pulled in at both ends so neighbouring seats stay apart.
function band(frame: Frame, [from, to]: readonly [number, number], radius: number, depth: number): string {
    const inset = (at: number): number => {
        const keys = (SEAT_GAP / 2 / at / Math.PI) * (frame.highKey - frame.lowKey);
        return Math.min(keys, (to - from) / 4);
    };
    const outer = radius + depth;
    return [
        `M ${coordinates(frame, from + inset(radius), radius)}`,
        `A ${radius} ${radius} 0 0 1 ${coordinates(frame, to - inset(radius), radius)}`,
        `L ${coordinates(frame, to - inset(outer), outer)}`,
        `A ${outer} ${outer} 0 0 0 ${coordinates(frame, from + inset(outer), outer)} Z`,
    ].join(' ');
}

function semicircle({ centre, base }: Frame, radius: number): string {
    return `M ${centre - radius} ${base} A ${radius} ${radius} 0 0 1 ${centre + radius} ${base}`;
}

function halfRing(frame: Frame, inner: number, outer: number): string {
    const { centre, base } = frame;
    const back = `L ${centre + inner} ${base} A ${inner} ${inner} 0 0 0 ${centre - inner} ${base} Z`;
    return `${semicircle(frame, outer)} ${back}`;
}

function blockGaps(block: LevainHallBlockSpec, metrics: HallMetrics): number {
    const aisle = block.chosen ? metrics.chosenAisle : metrics.restingAisle;
    const layerGaps = (block.layerCount - 1) * metrics.layerGap;
    const takeGaps = (block.rows.length - block.layerCount) * metrics.takeGap;
    return aisle + layerGaps + takeGaps;
}

function rowDepth(blocks: readonly LevainHallBlockSpec[], outer: number, metrics: HallMetrics): number {
    const rows = blocks.reduce((total, block) => total + block.rows.length, 0);
    const gaps = blocks.reduce((total, block) => total + blockGaps(block, metrics), 0);
    return Math.min(MAX_ROW, Math.floor((outer - metrics.middle - gaps) / rows));
}

function fitRows(blocks: readonly LevainHallBlockSpec[], outer: number) {
    const roomyDepth = rowDepth(blocks, outer, ROOMY);
    if (roomyDepth >= MIN_ROOMY_ROW) {
        return { metrics: ROOMY, depth: roomyDepth };
    }
    return { metrics: COMPACT, depth: Math.max(MIN_COMPACT_ROW, rowDepth(blocks, outer, COMPACT)) };
}

type Row = { radius: number; depth: number; chosen: boolean };

function placeSeat(frame: Frame, spec: LevainHallSeatSpec, { radius, depth, chosen }: Row): LevainHallSeat {
    const keys = [Math.max(spec.loKey, frame.lowKey), Math.min(spec.hiKey + 1, frame.highKey)] as const;
    const resting = Math.min(RESTING_LINE, depth);
    let line = band(frame, keys, radius + (depth - resting) / 2, resting);
    let light = 0;
    if (chosen) {
        line = band(frame, keys, radius, EDGE_LINE);
        light = spec.gain * FULL_LIGHT;
    }
    return {
        id: spec.id,
        area: band(frame, keys, radius, depth),
        line,
        light,
        label: spec.label,
        start: (keys[0] - frame.lowKey) / (frame.highKey - frame.lowKey),
        anchor: point(frame, (keys[0] + keys[1]) / 2, radius + depth),
    };
}

type PlacedBlock = {
    block: LevainHallBlock;
    front: number;
    end: number;
    layerCount: number;
    softestEnd: number;
    loudestFront: number;
};

function placeBlock(
    frame: Frame,
    spec: LevainHallBlockSpec,
    start: number,
    { metrics, depth }: ReturnType<typeof fitRows>
): PlacedBlock {
    const named = spec.chosen || metrics.restingAisle >= metrics.chosenAisle;
    const front = start + (spec.chosen ? metrics.chosenAisle : metrics.restingAisle);
    const seats: LevainHallSeat[] = [];
    let radius = front;
    let end = front;
    let softestEnd = front;
    let loudestFront = Number.POSITIVE_INFINITY;
    for (const [index, row] of spec.rows.entries()) {
        for (const seat of row.seats) {
            seats.push(placeSeat(frame, seat, { radius, depth, chosen: spec.chosen }));
        }
        end = radius + depth;
        if (row.layer === 0) {
            softestEnd = end;
        }
        if (row.layer === spec.layerCount - 1) {
            loudestFront = Math.min(loudestFront, radius);
        }
        const next = spec.rows[index + 1];
        radius = end + (next?.layer === row.layer ? metrics.takeGap : metrics.layerGap);
    }

    const block = {
        type: spec.type,
        name: spec.name,
        chosen: spec.chosen,
        area: halfRing(frame, start, end),
        namePath: named ? semicircle(frame, start + 5.5) : null,
        seats,
    };
    return { block, front, end, layerCount: spec.layerCount, softestEnd, loudestFront };
}

function keyLabels(frame: Frame, outer: number): LevainHallPicture['keyLabels'] {
    const { centre, base, lowKey, highKey } = frame;
    const radius = outer + 15;
    const lowest: LevainHallText & { tick: string | null } = {
        x: centre - radius,
        y: base + 4,
        text: formatMidiNoteName(lowKey) ?? '',
        anchor: 'middle',
        tick: null,
    };
    const labels = [lowest];
    for (let key = Math.ceil(lowKey / 12) * 12; key + 0.5 < highKey; key += 12) {
        const arcFromLowest = ((key + 0.5 - lowKey) / (highKey - lowKey)) * Math.PI * radius;
        if (arcFromLowest < 22) {
            continue;
        }
        const { x, y } = point(frame, key + 0.5, radius);
        const tick = `M ${coordinates(frame, key + 0.5, outer + 2)} L ${coordinates(frame, key + 0.5, outer + 6)}`;
        labels.push({ x, y: y + 4, text: formatMidiNoteName(key) ?? '', anchor: 'middle', tick });
    }
    return labels;
}

/** The radii "Loud" runs outward from and "Soft" runs inward from. */
function loudnessRadii({ front, end, layerCount, softestEnd, loudestFront }: PlacedBlock) {
    // Two layers meet in the middle, so their words sit either side of it.
    if (layerCount === 2) {
        const middle = Math.max(35, (front + end) / 2);
        return { loud: middle + 5, soft: middle - 5 };
    }
    // With more, the layers between keep the words apart.
    return { loud: loudestFront, soft: softestEnd };
}

function loudnessWords({ centre, base }: Frame, lit: PlacedBlock): LevainHallText[] {
    const { loud, soft } = loudnessRadii(lit);
    const y = base + 20;
    return [
        { x: centre - loud, y, text: 'Loud', anchor: 'end' },
        { x: centre - soft, y, text: 'Soft', anchor: 'start' },
        { x: centre + soft, y, text: 'Soft', anchor: 'end' },
        { x: centre + loud, y, text: 'Loud', anchor: 'start' },
    ];
}

/** The hall for a bank with at least one recording, drawn one unit to a pixel at this width. */
export function buildLevainHall({ width, ...input }: LevainHallInput): LevainHallPicture {
    const { blocks: specs, choice } = buildLevainHallBlocks(input);
    const roots = input.bank.recordings.map((recording) => recording.rootNote);
    const outer = Math.min(MAX_OUTER_RADIUS, Math.floor(width / 2) - SIDE_ROOM);
    const rows = fitRows(specs, outer);
    const base = outer + TOP_ROOM + rows.metrics.lift;
    const frame = { centre: width / 2, base, lowKey: Math.min(...roots), highKey: Math.max(...roots) + 3 };

    const gaps = specs.reduce((total, spec) => total + blockGaps(spec, rows.metrics), 0);
    const rowCount = specs.reduce((total, spec) => total + spec.rows.length, 0);
    const placed: PlacedBlock[] = [];
    let radius = outer - gaps - rowCount * rows.depth;
    for (const spec of specs) {
        const next = placeBlock(frame, spec, radius, rows);
        placed.push(next);
        radius = next.end;
    }

    const lit = placed.find(({ block }) => block.chosen);
    const readout = rows.metrics.lift > 0 ? { nameY: 48, detailY: 68 } : { nameY: base - 34, detailY: base - 13 };

    return {
        width,
        height: base + FOOT_ROOM,
        axis: `M ${frame.centre - outer} ${base + 5.5} H ${frame.centre + outer}`,
        blocks: placed.map(({ block }) => block),
        keyLabels: keyLabels(frame, outer),
        loudnessWords: lit && lit.layerCount > 1 ? loudnessWords(frame, lit) : [],
        choice: { ...choice, ...readout, x: frame.centre },
    };
}
