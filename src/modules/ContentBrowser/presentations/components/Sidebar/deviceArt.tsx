import { type CSSProperties } from 'react';

/** One stroke or fill of a device's line drawing, in the 160 x 96 artwork box. */
export type DeviceArtPath = {
    d: string;
    style: CSSProperties;
};

export type DeviceArtId =
    | 'fermenter'
    | 'toaster'
    | 'levain'
    | 'crumbs'
    | 'grand-boule'
    | 'dutch-oven'
    | 'gluten'
    | 'grinder'
    | 'bacteria'
    | 'crust'
    | 'proof'
    | 'yeast'
    | 'scoring';

const FILLED: CSSProperties = { fill: 'currentColor' };

const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

const path = (d: string, style: CSSProperties = {}): DeviceArtPath => ({ d, style });

const rectPath = (x: number, y: number, width: number, height: number): string =>
    `M${x} ${y}h${width}v${height}h${-width}z`;

const circlePath = (x: number, y: number, radius: number): string =>
    `M${x - radius} ${y}a${radius} ${radius} 0 1 0 ${radius * 2} 0a${radius} ${radius} 0 1 0 ${-radius * 2} 0z`;

const fermenterArt = (): DeviceArtPath[] =>
    range(6).map((level) => {
        const points = range(41).map((step) => {
            const angle = (step / 20) * Math.PI;
            const wave = Math.sin(angle) + (level / 7) * Math.sin(angle * 3);
            const x = (18 + step * 2.6 + level * 4).toFixed(1);
            const y = (66 - level * 8 - wave * 11).toFixed(1);
            return `${x} ${y}`;
        });
        return path(`M${points.join('L')}`, { opacity: 0.25 + level * 0.15 });
    });

const toasterArt = (): DeviceArtPath[] => {
    const lit = [0, 3, 6, 8, 11, 12, 14];
    return range(16).map((index) =>
        path(
            rectPath(40 + (index % 4) * 21, 9 + Math.floor(index / 4) * 20, 17, 16),
            lit.includes(index) ? FILLED : { opacity: 0.6 }
        )
    );
};

const levainArt = (): DeviceArtPath[] =>
    range(4).map((ring) =>
        path(`M${66 - ring * 15} 82A${15 + ring * 15} ${13 + ring * 15} 0 0 1 ${96 + ring * 15} 82`, {
            strokeWidth: 7,
            strokeLinecap: 'butt',
            strokeDasharray: `${7 + ring} 5`,
            opacity: 1 - ring * 0.2,
        })
    );

const crumbsArt = (): DeviceArtPath[] => {
    const grains = range(33).map((step) => {
        const distance = [22, 13, 6].map((offset) => step - offset).find((value) => value >= 0) ?? step + 3;
        const height = Math.round(32 * Math.exp(-distance / 4) + 3);
        return `M${16 + step * 4} ${48 - height}V${48 + height}`;
    });
    return [
        path(grains.join(''), { strokeWidth: 2.4 }),
        path('M54 10V86M88 10V86M114 10V86', { strokeDasharray: '3 3', opacity: 0.55 }),
    ];
};

const grandBouleArt = (): DeviceArtPath[] => [
    ...range(10).map((keyIndex) => path(rectPath(15 + keyIndex * 13, 18, 13, 60), { opacity: 0.75 })),
    ...[0, 1, 3, 4, 5, 7, 8].map((keyIndex) => path(rectPath(24 + keyIndex * 13, 18, 8, 36), FILLED)),
];

const dutchOvenArt = (): DeviceArtPath[] =>
    range(27).map((step) => {
        const scale = step % 2 ? 0.72 : 1;
        const height = (58 * Math.exp(-step / 8) * scale + 2).toFixed(1);
        return path(`M${28 + step * 4} 80v-${height}`, { strokeWidth: 2.4, opacity: 1 - step / 34 });
    });

const glutenArt = (): DeviceArtPath[] => [
    path('M36 84L112 8', { strokeDasharray: '2 4', opacity: 0.5 }),
    path('M36 84L76 44Q88 33 102 31L130 26', { strokeWidth: 2.6 }),
    path('M36 8V84H130', { opacity: 0.4 }),
];

const grinderArt = (): DeviceArtPath[] => [
    path(rectPath(28, 12, 104, 72)),
    ...range(5).map((knob) => {
        const x = 44 + knob * 18;
        return path(`${circlePath(x, 25, 5)}M${x} 25l${knob - 2} -4.5`);
    }),
    path('M28 37H132'),
    path(circlePath(60, 61, 17) + circlePath(100, 61, 17)),
    path(circlePath(60, 61, 6) + circlePath(100, 61, 6), FILLED),
];

const bacteriaArt = (): DeviceArtPath[] => {
    const bubbles: [number, number, number][] = [
        [62, 38, 9],
        [84, 30, 5],
        [97, 47, 11],
        [74, 60, 7],
        [57, 57, 3.5],
        [90, 66, 4],
        [78, 44, 3],
    ];
    return [
        path(circlePath(80, 48, 38)),
        path(circlePath(80, 48, 33), { opacity: 0.4 }),
        ...bubbles.map(([x, y, radius]) => path(circlePath(x, y, radius), { ...FILLED, fillOpacity: 0.55 })),
    ];
};

const crustArt = (): DeviceArtPath[] => {
    const wave = range(61).map((step) => {
        const envelope = 18 + 22 * Math.abs(Math.sin(step / 9));
        const offset = Math.max(-24, Math.min(24, Math.sin(step / 2.1) * envelope));
        return `${20 + step * 2} ${(48 - offset).toFixed(1)}`;
    });
    return [
        path('M16 22H144M16 74H144', { strokeDasharray: '5 3', opacity: 0.55 }),
        path(`M${wave.join('L')}`, { strokeWidth: 2.2 }),
    ];
};

const proofArt = (): DeviceArtPath[] => {
    const rows: [y: number, barEnd: number][] = [
        [30, 104],
        [46, 92],
        [62, 112],
        [78, 84],
    ];
    return [
        ...rows.flatMap(([y, barEnd]) => [
            path(`M30 ${y - 8}H130`, { opacity: 0.3 }),
            path(`M30 ${y - 8}H${barEnd}`, { strokeWidth: 6 }),
        ]),
        path('M118 12V82', { strokeDasharray: '2 3' }),
    ];
};

// A rising arpeggio of small blocks: the dough climbing as yeast works.
const yeastArt = (): DeviceArtPath[] =>
    range(5).map((step) =>
        path(rectPath(24 + step * 24, 70 - step * 12, 14, 12), step === 4 ? FILLED : { opacity: 0.6 })
    );

// A tuner strobe: a row of ticks with the centre tick marked.
const scoringArt = (): DeviceArtPath[] =>
    range(21).map((tick) => {
        const isCentre = tick === 10;
        const x = (16 + tick * 6.4).toFixed(1);
        return isCentre ? path(`M${x} 30V64`, { strokeWidth: 2.4 }) : path(`M${x} 40V56`, { opacity: 0.5 });
    });

const ART_BY_DEVICE: Record<DeviceArtId, () => DeviceArtPath[]> = {
    fermenter: fermenterArt,
    toaster: toasterArt,
    levain: levainArt,
    crumbs: crumbsArt,
    'grand-boule': grandBouleArt,
    'dutch-oven': dutchOvenArt,
    gluten: glutenArt,
    grinder: grinderArt,
    bacteria: bacteriaArt,
    crust: crustArt,
    proof: proofArt,
    yeast: yeastArt,
    scoring: scoringArt,
};

export const deviceArt = (id: DeviceArtId): DeviceArtPath[] => ART_BY_DEVICE[id]();
