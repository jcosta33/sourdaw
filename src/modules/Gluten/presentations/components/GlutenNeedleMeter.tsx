import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    METER_FULL_DB,
    METER_HEIGHT,
    METER_MARKS_DB,
    METER_PIVOT_X,
    METER_PIVOT_Y,
    METER_WIDTH,
    meterPoint,
    needleTransform,
} from '../helpers/glutenMeterScale';
import { useNeedleMotion } from '../hooks/useNeedleMotion';

const SCALE_RADIUS = 138;
const HOT_RADIUS = 135;
const HOT_FROM_DB = 10;
const TICKS_DB = [20, 15, 10, 8.5, 7, 6, 5, 4, 3, 2, 1, 0];

function at(db: number, radius: number): string {
    const { x, y } = meterPoint(db, radius);
    return `${x.toFixed(1)} ${y.toFixed(1)}`;
}

function arcBetween(fromDb: number, toDb: number, radius: number): string {
    return `M${at(fromDb, radius)}A${radius} ${radius} 0 0 1 ${at(toDb, radius)}`;
}

const SCALE_ARC = arcBetween(METER_FULL_DB, 0, SCALE_RADIUS);
const HOT_ARC = arcBetween(METER_FULL_DB, HOT_FROM_DB, HOT_RADIUS);
// A marked value has a longer tick than the ones between.
const TICKS = TICKS_DB.map((db) => `M${at(db, SCALE_RADIUS)}L${at(db, METER_MARKS_DB.includes(db) ? 146 : 142)}`).join(
    ''
);
const MARKS = METER_MARKS_DB.map((db) => {
    const { x, y } = meterPoint(db, 157);
    // Lowered by about a third of the type size, to centre the figure on its ray.
    return { db, x: x.toFixed(1), y: (y + 4).toFixed(1) };
});

// SVG paint is not replaced under forced colours, so each mark names the system colour it takes.
const SCALE_CLASS_NAME = 'stroke-screen-scale forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.6]';
const TEXT_CLASS_NAME = 'fill-screen-scale font-display text-[11px] forced-colors:fill-[CanvasText]';
const GLOW_CLASS_NAME =
    'bg-[radial-gradient(ellipse_85%_80%_at_50%_108%,var(--color-screen-glow),transparent_78%)] forced-colors:bg-none';

/** Gain reduction on a needle. `grDb` is the engine's reading, zero or below. */
export const GlutenNeedleMeter = ({ grDb, label }: { grDb: number; label: string }): ReactElement => {
    // A reading that is not a number would stick in the needle's motion, so it counts as no reduction.
    const reading = Number.isFinite(grDb) ? grDb : 0;
    const needleRef = useNeedleMotion(-reading);
    // Round to one decimal so the announced value matches the Grab readout.
    const displayGrDb = Math.round(reading * 10) / 10;

    return (
        <div
            role="meter"
            aria-label={label}
            // Range allows up to 60 dB of reduction.
            aria-valuemin={-60}
            aria-valuemax={0}
            aria-valuenow={displayGrDb}
            aria-valuetext={`${displayGrDb.toFixed(1)} dB of gain reduction`}
            className={cn(
                // As wide as its place gives; the scale stays centred at its drawn size.
                'daw-screen h-[126px] w-full overflow-hidden rounded-[3px]',
                GLOW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <svg aria-hidden="true" className="block size-full">
                <svg viewBox={`0 0 ${METER_WIDTH} ${METER_HEIGHT}`} width="100%" height="100%">
                    <path d={SCALE_ARC} fill="none" strokeWidth={1.2} className={SCALE_CLASS_NAME} />
                    <path
                        data-slot="meter-hot"
                        d={HOT_ARC}
                        fill="none"
                        strokeWidth={3}
                        className="stroke-screen-scale-high forced-colors:stroke-[CanvasText]"
                    />
                    <path d={TICKS} fill="none" strokeWidth={1.2} className={SCALE_CLASS_NAME} />
                    {MARKS.map((mark) => (
                        <text key={mark.db} x={mark.x} y={mark.y} textAnchor="middle" className={TEXT_CLASS_NAME}>
                            {mark.db}
                        </text>
                    ))}
                    <path
                        ref={needleRef}
                        data-slot="meter-needle"
                        d={`M${METER_PIVOT_X} ${METER_PIVOT_Y}L${METER_PIVOT_X} 42`}
                        transform={needleTransform(0)}
                        strokeWidth={1.6}
                        className="stroke-cap-pointer forced-colors:stroke-[CanvasText]"
                    />
                </svg>
                {/* Outside the scale's own box, so the name stays in the screen's corner however wide it is. */}
                <text x={12} y={115} className={TEXT_CLASS_NAME}>
                    Reduction, dB
                </text>
            </svg>
        </div>
    );
};
