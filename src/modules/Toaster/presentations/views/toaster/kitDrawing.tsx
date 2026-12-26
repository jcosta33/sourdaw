import { type ReactElement } from 'react';

import { type KitFamilyId } from './kitFamily';

const WIDTH = 126;
const HEIGHT = 77;
const LINE_WIDTH = 1.2;
const CORNER = 0.8;

/** A step pattern, one character per step. */
const MACHINE_ROWS = ['x.....x.', '....x...', 'x.x.x.x.', '...x...x', 'x..x.x..'];

function MachinesDrawing(): ReactElement {
    const steps = MACHINE_ROWS.flatMap((row, y) =>
        Array.from(row, (step, x) => ({ x: x * 16, y: y * 16, isOn: step === 'x' }))
    );
    return (
        <>
            {steps.map(({ x, y, isOn }) => (
                <rect key={`${x}-${y}`} x={x} y={y} width={13} height={13} rx={CORNER} opacity={isOn ? 1 : 0.15} />
            ))}
        </>
    );
}

/** Four on the floor: one beat's bars, drawn four times. */
const CLUB_BEAT = [HEIGHT, 14, 36, 14];

function ClubDrawing(): ReactElement {
    const bars = Array.from({ length: 16 }, (_, index) => ({
        x: index * 8,
        height: CLUB_BEAT[index % CLUB_BEAT.length] ?? 0,
    }));
    return (
        <>
            {bars.map(({ x, height }) => (
                <rect
                    key={x}
                    x={x}
                    y={HEIGHT - height}
                    width={5}
                    height={height}
                    rx={CORNER}
                    opacity={height === HEIGHT ? 1 : 0.42}
                />
            ))}
        </>
    );
}

const WAVEFORM_HEIGHTS = [
    77, 60, 46, 34, 24, 16, 10, 6, 52, 40, 28, 18, 10, 6, 32, 20, 68, 54, 40, 28, 18, 12, 28, 18, 60, 46, 32, 22, 14,
    40, 24, 12,
];

function BeatsDrawing(): ReactElement {
    const bars = WAVEFORM_HEIGHTS.map((height, index) => ({ x: index * 4, height }));
    return (
        <>
            {bars.map(({ x, height }) => (
                <rect key={x} x={x} y={(HEIGHT - height) / 2} width={2.4} height={height} rx={CORNER} opacity={0.95} />
            ))}
        </>
    );
}

const DRUM_HEADS = [
    { cx: 31, cy: 48, rx: 30, ry: 28 },
    { cx: 75, cy: 18, rx: 19, ry: 17 },
    { cx: 102, cy: 55, rx: 23, ry: 21 },
];
const DRUM_RINGS = [
    { scale: 1, opacity: 1 },
    { scale: 0.74, opacity: 0.65 },
    { scale: 0.48, opacity: 0.42 },
    { scale: 0.22, opacity: 0.28 },
];

function PlayedDrawing(): ReactElement {
    return (
        <g fill="none" stroke="currentColor" strokeWidth={LINE_WIDTH}>
            {DRUM_HEADS.map(({ cx, cy, rx, ry }) => (
                <g key={cx}>
                    {DRUM_RINGS.map(({ scale, opacity }) => (
                        <ellipse key={scale} cx={cx} cy={cy} rx={rx * scale} ry={ry * scale} opacity={opacity} />
                    ))}
                </g>
            ))}
        </g>
    );
}

const WAVE_COUNT = 9;
const WAVE_SEGMENTS = 42;

/** A sine that swells from nothing at the left edge and back to nothing at the right. */
function getWavePath(index: number): string {
    const middle = 10 + index * 7.2;
    const swell = 5.4 + 1.4 * Math.min(index, WAVE_COUNT - 1 - index);
    const points = Array.from({ length: WAVE_SEGMENTS + 1 }, (_, segment) => {
        const along = segment / WAVE_SEGMENTS;
        const y = middle + swell * Math.sin(Math.PI * along) * Math.sin(6 * along + 0.55 * index);
        return `${along * WIDTH} ${y.toFixed(1)}`;
    });
    return `M${points.join(' L')}`;
}

const WAVES = Array.from({ length: WAVE_COUNT }, (_, index) => ({
    path: getWavePath(index),
    opacity: 1 - index / 10,
}));

function TextureDrawing(): ReactElement {
    return (
        <g fill="none" stroke="currentColor" strokeWidth={LINE_WIDTH} strokeLinecap="round">
            {WAVES.map(({ path, opacity }) => (
                <path key={path} d={path} opacity={opacity} />
            ))}
        </g>
    );
}

const DRAWINGS: Record<KitFamilyId, () => ReactElement> = {
    machines: MachinesDrawing,
    club: ClubDrawing,
    beats: BeatsDrawing,
    played: PlayedDrawing,
    texture: TextureDrawing,
};

/** What a family of kits sounds like, as a picture in the text colour round it. Decoration: its heading names it. */
export const KitDrawing = ({ family, className }: { family: KitFamilyId; className?: string }): ReactElement => {
    const Drawing = DRAWINGS[family];
    return (
        <svg
            aria-hidden="true"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            width={WIDTH}
            height={HEIGHT}
            fill="currentColor"
            className={className}
        >
            <Drawing />
        </svg>
    );
};
