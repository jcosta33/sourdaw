import { type InstrumentId } from '../../models/LevainPatch';

export type LevainSeatingFamily = 'Strings' | 'Woodwinds' | 'Brass' | 'Percussion';

export const LEVAIN_SEATING_FAMILIES: readonly ('All' | LevainSeatingFamily)[] = [
    'All',
    'Strings',
    'Woodwinds',
    'Brass',
    'Percussion',
];

export type LevainSeatStroke = 'held' | 'short' | 'pluck';

export const LEVAIN_PLAN_WIDTH = 760;
export const LEVAIN_PLAN_HEIGHT = 400;

export type LevainSeatingDot = {
    index: number;
    cx: string;
    cy: string;
    stroke: LevainSeatStroke;
};

export type LevainSeatingWedge = {
    id: InstrumentId;
    name: string;
    family: LevainSeatingFamily;
    wedgePath: string;
    labelPath: string;
    dots: readonly LevainSeatingDot[];
    articulationSummary: string;
    tipAnchor: { x: number; y: number };
    hitCenter: { x: number; y: number };
};

export type LevainSeatingGroup = {
    family: LevainSeatingFamily;
    wedges: readonly LevainSeatingWedge[];
};

type SeatingArticulation = 'sustain' | 'tremolo' | 'spiccato' | 'staccato' | 'pizzicato';

type RingInstrumentSpec = {
    id: InstrumentId;
    name: string;
    recordings: readonly (readonly [SeatingArticulation, number])[];
};

type RingSpec = {
    family: LevainSeatingFamily;
    r0: number;
    r1: number;
    instruments: readonly RingInstrumentSpec[];
};

const ARTICULATION_LABELS: Record<SeatingArticulation, string> = {
    sustain: 'Long',
    tremolo: 'Tremolo',
    spiccato: 'Spiccato',
    staccato: 'Staccato',
    pizzicato: 'Pizzicato',
};

const STROKE_BY_ARTICULATION: Record<SeatingArticulation, LevainSeatStroke> = {
    sustain: 'held',
    tremolo: 'held',
    pizzicato: 'pluck',
    spiccato: 'short',
    staccato: 'short',
};

const RINGS: readonly RingSpec[] = [
    {
        family: 'Strings',
        r0: 160,
        r1: 244,
        instruments: [
            {
                id: 'violin-1',
                name: 'Solo Violin',
                recordings: [
                    ['sustain', 30],
                    ['spiccato', 60],
                    ['pizzicato', 44],
                    ['tremolo', 27],
                ],
            },
            {
                id: 'violin-2',
                name: 'Violins II',
                recordings: [
                    ['sustain', 22],
                    ['spiccato', 44],
                    ['pizzicato', 44],
                    ['tremolo', 21],
                ],
            },
            {
                id: 'viola',
                name: 'Violas',
                recordings: [
                    ['spiccato', 48],
                    ['pizzicato', 46],
                    ['sustain', 26],
                ],
            },
            {
                id: 'cello',
                name: 'Cellos',
                recordings: [
                    ['sustain', 27],
                    ['spiccato', 52],
                    ['pizzicato', 52],
                ],
            },
            {
                id: 'double-bass',
                name: 'Basses',
                recordings: [
                    ['sustain', 26],
                    ['pizzicato', 40],
                    ['spiccato', 42],
                ],
            },
        ],
    },
    {
        family: 'Woodwinds',
        r0: 252,
        r1: 308,
        instruments: [
            {
                id: 'piccolo',
                name: 'Piccolo',
                recordings: [
                    ['sustain', 5],
                    ['staccato', 5],
                ],
            },
            {
                id: 'flute',
                name: 'Flutes',
                recordings: [
                    ['sustain', 13],
                    ['staccato', 48],
                ],
            },
            {
                id: 'oboe',
                name: 'Oboes',
                recordings: [
                    ['sustain', 18],
                    ['staccato', 51],
                ],
            },
            {
                id: 'clarinet',
                name: 'Clarinets',
                recordings: [
                    ['sustain', 33],
                    ['staccato', 64],
                ],
            },
            {
                id: 'bassoon',
                name: 'Bassoons',
                recordings: [
                    ['sustain', 25],
                    ['staccato', 46],
                ],
            },
        ],
    },
    {
        family: 'Brass',
        r0: 316,
        r1: 370,
        instruments: [
            {
                id: 'horn',
                name: 'Horns',
                recordings: [
                    ['sustain', 29],
                    ['staccato', 54],
                ],
            },
            {
                id: 'trumpet',
                name: 'Trumpets',
                recordings: [
                    ['sustain', 22],
                    ['staccato', 66],
                ],
            },
            {
                id: 'trombone',
                name: 'Trombones',
                recordings: [
                    ['sustain', 31],
                    ['staccato', 55],
                ],
            },
            {
                id: 'tuba',
                name: 'Tuba',
                recordings: [
                    ['sustain', 23],
                    ['staccato', 64],
                ],
            },
        ],
    },
    {
        family: 'Percussion',
        r0: 378,
        r1: 428,
        instruments: [
            { id: 'glockenspiel', name: 'Glockenspiel', recordings: [['sustain', 6]] },
            { id: 'timpani', name: 'Timpani', recordings: [['sustain', 28]] },
            { id: 'marimba', name: 'Marimba', recordings: [['sustain', 10]] },
        ],
    },
];

const CENTER_X = 380;
const CENTER_Y = 474;
const HALF_SPAN_RAD = (58 * Math.PI) / 180;
const DOT_STEP = 4;
const ROW_STEP = 4.8;

type PolarPoint = { x: number; y: number };

function polarPoint(radius: number, angle: number): PolarPoint {
    return { x: CENTER_X + radius * Math.sin(angle), y: CENTER_Y - radius * Math.cos(angle) };
}

function formatPolarPoint(radius: number, angle: number): string {
    const pt = polarPoint(radius, angle);
    return `${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
}

type DotLayoutInput = {
    recordings: RingInstrumentSpec['recordings'];
    innerRadius: number;
    labelRadius: number;
    startAngle: number;
    endAngle: number;
};

function buildDots({
    recordings,
    innerRadius,
    labelRadius,
    startAngle,
    endAngle,
}: DotLayoutInput): readonly LevainSeatingDot[] {
    const strokes: LevainSeatStroke[] = [];
    for (const [articulation, count] of recordings) {
        const stroke = STROKE_BY_ARTICULATION[articulation];
        for (let step = 0; step < count; step += 1) {
            strokes.push(stroke);
        }
    }

    const rows: { radius: number; count: number }[] = [];
    let remaining = strokes.length;
    let rowRadius = labelRadius - 10.5;
    while (remaining > 0 && rowRadius > innerRadius + 2) {
        const fit = Math.floor(((endAngle - startAngle) * rowRadius - 12) / DOT_STEP);
        const rowCount = Math.min(remaining, fit);
        rows.push({ radius: rowRadius, count: rowCount });
        remaining -= rowCount;
        rowRadius -= ROW_STEP;
    }

    const midAngle = (startAngle + endAngle) / 2;
    const dots: LevainSeatingDot[] = [];
    let dotIndex = 0;
    for (const row of rows) {
        for (let col = 0; col < row.count; col += 1) {
            const angle = midAngle + ((col - (row.count - 1) / 2) * DOT_STEP) / row.radius;
            const pos = polarPoint(row.radius, angle);
            const stroke = strokes[dotIndex];
            if (stroke !== undefined) {
                dots.push({ index: dotIndex, cx: pos.x.toFixed(1), cy: pos.y.toFixed(1), stroke });
            }
            dotIndex += 1;
        }
    }
    return dots;
}

type TipAnchorInput = {
    outerRadius: number;
    labelRadius: number;
    startAngle: number;
    endAngle: number;
};

function computeTipAnchor({ outerRadius, labelRadius, startAngle, endAngle }: TipAnchorInput): PolarPoint {
    const midAngle = (startAngle + endAngle) / 2;
    const labelCenter = polarPoint(labelRadius, midAngle);
    const outerYs = [polarPoint(outerRadius, startAngle).y, polarPoint(outerRadius, endAngle).y];
    if (startAngle < 0 && endAngle > 0) {
        outerYs.push(polarPoint(outerRadius, 0).y);
    }
    return { x: labelCenter.x, y: Math.min(...outerYs) - 4 };
}

function buildWedge(ring: RingSpec, spec: RingInstrumentSpec, index: number): LevainSeatingWedge {
    const { r0, r1, instruments } = ring;
    const count = instruments.length;
    const midRadius = (r0 + r1) / 2;
    const gap = 2 / midRadius;
    const startAngle = -HALF_SPAN_RAD + (2 * HALF_SPAN_RAD * index) / count + gap;
    const endAngle = -HALF_SPAN_RAD + (2 * HALF_SPAN_RAD * (index + 1)) / count - gap;
    const midAngle = (startAngle + endAngle) / 2;
    const labelRadius = r1 - 17;

    const p00 = formatPolarPoint(r0, startAngle);
    const p10 = formatPolarPoint(r1, startAngle);
    const p11 = formatPolarPoint(r1, endAngle);
    const p01 = formatPolarPoint(r0, endAngle);
    const wedgePath = `M${p00}L${p10}A${r1} ${r1} 0 0 1 ${p11}L${p01}A${r0} ${r0} 0 0 0 ${p00}Z`;

    const labelStart = formatPolarPoint(labelRadius, midAngle - 0.4);
    const labelEnd = formatPolarPoint(labelRadius, midAngle + 0.4);
    const labelPath = `M${labelStart}A${labelRadius} ${labelRadius} 0 0 1 ${labelEnd}`;

    return {
        id: spec.id,
        name: spec.name,
        family: ring.family,
        wedgePath,
        labelPath,
        dots: buildDots({ recordings: spec.recordings, innerRadius: r0, labelRadius, startAngle, endAngle }),
        articulationSummary: spec.recordings.map(([articulation]) => ARTICULATION_LABELS[articulation]).join(', '),
        tipAnchor: computeTipAnchor({ outerRadius: r1, labelRadius, startAngle, endAngle }),
        hitCenter: polarPoint(midRadius, midAngle),
    };
}

export const LEVAIN_SEATING_GROUPS: readonly LevainSeatingGroup[] = RINGS.map((ring) => ({
    family: ring.family,
    wedges: ring.instruments.map((spec, index) => buildWedge(ring, spec, index)),
}));

export const LEVAIN_SEATING_WEDGES: readonly LevainSeatingWedge[] = LEVAIN_SEATING_GROUPS.flatMap(
    (group) => group.wedges
);

export function matchesSeatingFilter(
    wedge: LevainSeatingWedge,
    family: 'All' | LevainSeatingFamily,
    search: string
): boolean {
    if (family !== 'All' && wedge.family !== family) {
        return false;
    }
    const query = search.trim().toLowerCase();
    if (query === '') {
        return true;
    }
    return `${wedge.name} ${wedge.family}`.toLowerCase().includes(query);
}
