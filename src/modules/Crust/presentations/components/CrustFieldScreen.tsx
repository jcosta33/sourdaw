import { type ReactElement, useId } from 'react';

import { type CrustStereoMode } from '../../models/CrustPatch';
import { CRUST_HIT_PANS, crustPanAt, crustSteppedPan } from '../helpers/crustHitMoves';
import { type CrustChannelPair, type CrustHitRun } from '../helpers/crustHitRun';
import { crustLinePath, type CrustPoint } from '../helpers/crustLandGeometry';
import { crustGainFigure, crustIsTaking, crustLevelDb, crustPanName } from '../helpers/crustPictureLabels';
import {
    CRUST_FIGURE_CLASS_NAME,
    CRUST_GRID_CLASS_NAME,
    CRUST_TAKEN_FIGURE_CLASS_NAME,
} from '../helpers/crustScreenInk';
import { type CrustFieldReading, crustFieldDirection, crustFieldGains } from '../helpers/crustStereoField';

import { CrustHitHandle } from './CrustHitHandle';
import { CrustScreen } from './CrustScreen';

const FIELD_SCREEN_SIZE = { width: 300, height: 148 };

const UNTOUCHED: CrustChannelPair = [1, 1];
const RING_STEPS = 144;
/** The directions shown moving, fifteen degrees apart from hard left to hard right and beyond. */
const DIRECTIONS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];
/** How strongly the field is drawn at each later time, fainter the further it has opened again. */
const LATER_OPACITIES: Readonly<Record<number, number>> = { 25: 1, 50: 0.96, 100: 0.92, 200: 0.88 };
/** How strong both of the field's fills are, low enough that every ring and the handle's focus ring keep 3:1. */
const FIELD_FILL_OPACITY = 0.18;

/** Mid is straight up and side grows to the right, around a centre near the foot of the screen. */
type FieldLayout = { width: number; centreX: number; centreY: number; radius: number };

function fieldLayout({ width, height }: { width: number; height: number }): FieldLayout {
    return { width, centreX: width / 2, centreY: height - 14, radius: Math.min(112, width / 2 - 38) };
}

const fieldPoint = ({ centreX, centreY, radius }: FieldLayout, mid: number, side: number): CrustPoint => [
    centreX + side * radius,
    centreY - mid * radius,
];

/** Where the sound from one angle ends up once the two channels take their gains. */
function movedPoint(layout: FieldLayout, mode: CrustStereoMode, gains: CrustChannelPair, angle: number): CrustPoint {
    const to = crustFieldDirection(mode, gains, { mid: Math.cos(angle), side: Math.sin(angle) });

    return fieldPoint(layout, to.mid, to.side);
}

function ringPath(layout: FieldLayout, mode: CrustStereoMode, gains: CrustChannelPair): string {
    const points = Array.from({ length: RING_STEPS + 1 }, (_, index) =>
        movedPoint(layout, mode, gains, (index * 2 * Math.PI) / RING_STEPS)
    );

    return `${crustLinePath(points)}Z`;
}

/** The field untouched, the field at the hit inside it, and how it opens again. */
const Field = ({
    layout,
    mode,
    readings,
    atHit,
}: {
    layout: FieldLayout;
    mode: CrustStereoMode;
    readings: readonly CrustFieldReading[];
    atHit: CrustChannelPair;
}): ReactElement => {
    const clipId = useId().replaceAll(/[^\w-]/g, '');
    const untouched = ringPath(layout, mode, UNTOUCHED);
    const pressed = ringPath(layout, mode, atHit);

    return (
        <>
            <clipPath id={clipId}>
                <rect width={layout.width} height={layout.centreY} />
            </clipPath>
            <path
                d={`M${layout.centreX - layout.radius} ${layout.centreY + 0.5}h${2 * layout.radius}`}
                className={CRUST_GRID_CLASS_NAME}
            />
            <g clipPath={`url(#${clipId})`} fill="none">
                <path
                    fillRule="evenodd"
                    d={`${untouched}${pressed}`}
                    fillOpacity={FIELD_FILL_OPACITY}
                    className="fill-screen-reduction forced-colors:fill-none"
                />
                <path
                    data-slot="field-inner"
                    d={pressed}
                    fill="var(--color-part-indigo)"
                    opacity={FIELD_FILL_OPACITY}
                    className="forced-colors:fill-none"
                />
                {DIRECTIONS.map((step) => {
                    const angle = (step * Math.PI) / 12;
                    const from = movedPoint(layout, mode, UNTOUCHED, angle);

                    return (
                        <path
                            key={step}
                            data-slot="field-move"
                            d={crustLinePath([from, movedPoint(layout, mode, atHit, angle)])}
                            className="stroke-screen-reduction forced-colors:stroke-[CanvasText]"
                        />
                    );
                })}
                {readings.map((reading) => (
                    <path
                        key={reading.ms}
                        data-slot="field-later"
                        d={ringPath(layout, mode, reading.gains)}
                        stroke="var(--color-part-indigo)"
                        strokeOpacity={LATER_OPACITIES[reading.ms]}
                        className="forced-colors:stroke-[CanvasText]"
                    />
                ))}
                <path
                    data-slot="field-untouched"
                    d={untouched}
                    className="stroke-choice-idle forced-colors:stroke-[CanvasText]"
                />
                <path
                    data-slot="field-pressed"
                    d={pressed}
                    strokeWidth={1.8}
                    className="stroke-screen-reduction forced-colors:stroke-[Highlight]"
                />
            </g>
        </>
    );
};

/** One channel's figure: where it stands, which way its text runs from there and what the channel loses. */
type ChannelSide = { x: number; anchor: 'start' | 'end'; db: number };

/** What each of the two channels loses at the hit, named at its own side of the screen. */
const ChannelFigures = ({
    layout,
    mode,
    atHit,
}: {
    layout: FieldLayout;
    mode: CrustStereoMode;
    atHit: CrustChannelPair;
}): ReactElement => {
    const names = mode === 'ms' ? ['Mid', 'Side'] : ['Left', 'Right'];
    const sides: ChannelSide[] = [
        { x: 12, anchor: 'start', db: crustLevelDb(atHit[0]) },
        { x: layout.width - 12, anchor: 'end', db: crustLevelDb(atHit[1]) },
    ];
    const corner = layout.radius * Math.SQRT1_2;

    return (
        <>
            <text x={layout.centreX - corner - 7} y={layout.centreY - corner - 3} textAnchor="end">
                L
            </text>
            <text x={layout.centreX + corner + 7} y={layout.centreY - corner - 3}>
                R
            </text>
            {sides.map((side, index) => (
                <g key={names[index]} textAnchor={side.anchor}>
                    <text x={side.x} y={22}>
                        {names[index]}
                    </text>
                    <text
                        data-slot="channel-take"
                        x={side.x}
                        y={38}
                        className={crustIsTaking(side.db) ? CRUST_TAKEN_FIGURE_CLASS_NAME : CRUST_FIGURE_CLASS_NAME}
                    >
                        {crustGainFigure(side.db)}
                    </text>
                </g>
            ))}
        </>
    );
};

type CrustFieldScreenProps = {
    run: CrustHitRun;
    /** Where the hit's handle stands, which the run may trail by a frame. */
    pan: number;
    onMoveHit: (pan: number) => void;
};

/** What the hit does to the stereo field, with a point that moves the hit between left and right. */
export const CrustFieldScreen = ({ run, pan, onMoveHit }: CrustFieldScreenProps): ReactElement => {
    const [first, ...later] = crustFieldGains(run);
    const atHit = first?.gains ?? UNTOUCHED;

    return (
        <CrustScreen
            label="What the hit does to the stereo field"
            role="group"
            fallback={FIELD_SCREEN_SIZE}
            className="h-[148px]"
            onDrag={(point, size) => {
                const { centreX, centreY } = fieldLayout(size);
                onMoveHit(crustPanAt(point.x - centreX, centreY - point.y));
            }}
        >
            {(size) => {
                const layout = fieldLayout(size);
                const angle = (pan * Math.PI) / 180;
                const [x, y] = fieldPoint(layout, Math.cos(angle), Math.sin(angle));

                return (
                    <>
                        <Field layout={layout} mode={run.stereoMode} readings={later} atHit={atHit} />
                        <ChannelFigures layout={layout} mode={run.stereoMode} atHit={atHit} />
                        <CrustHitHandle
                            name="Place of the hit in the stereo field"
                            hint="Drag to try the hit at another place between left and right"
                            slider={{ range: CRUST_HIT_PANS, now: Math.round(pan), text: crustPanName(pan) }}
                            point={{ x, y }}
                            onStep={(step) => onMoveHit(crustSteppedPan(pan, step))}
                        />
                    </>
                );
            }}
        </CrustScreen>
    );
};
