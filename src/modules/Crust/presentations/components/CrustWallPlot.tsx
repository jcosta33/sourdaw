import { type ReactElement, useId, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type CrustWallFeed } from '../helpers/crustWallFeed';
import { ceilingPath, WALL_GRID_PATH, wallPaths } from '../helpers/crustWallPaths';
import {
    CRUST_PLOT_BOX,
    WALL_BOTTOM,
    WALL_GRID_DB,
    WALL_MAX_DB,
    WALL_MIN_DB,
    WALL_TOP,
    wallPlace,
    wallX,
} from '../helpers/crustWallScale';
import { useCrustFeedDrawing } from '../hooks/useCrustFeedDrawing';

const TIME_LABELS = ['Now', '1 s', '2 s', '3 s', '4 s'];
/** A second is fifteen rows of four units. */
const SECOND_HEIGHT = 60;
/** Labels left out where the ruler is too narrow to hold every one. */
const CROWDED_LABELS = new Set([-24, -12, 6]);

/** A whole level on the ruler's scale: a plus or a true minus sign, and the unit on the last one. */
function gridLabel(db: number): string {
    const unit = db === WALL_MAX_DB ? ' dB' : '';
    const size = `${String(Math.abs(db))}${unit}`;
    if (db > 0) {
        return `+${size}`;
    }
    if (db < 0) {
        return `−${size}`;
    }
    return size;
}

const ScaleLabels = (): ReactElement => (
    <>
        {TIME_LABELS.map((label, second) => (
            <span key={label} className="absolute left-4" style={{ top: WALL_TOP - 2 + second * SECOND_HEIGHT }}>
                {label}
            </span>
        ))}
        {WALL_GRID_DB.map((db) => (
            <span
                key={db}
                className={cn(
                    'absolute whitespace-nowrap',
                    db === WALL_MAX_DB ? '-translate-x-full' : '-translate-x-1/2',
                    CROWDED_LABELS.has(db) && 'hidden @[520px]:inline'
                )}
                style={{ top: WALL_BOTTOM + 6, left: wallPlace(db) }}
            >
                {gridLabel(db)}
            </span>
        ))}
    </>
);

/** The rows' fill, from faint at the left to its fullest at the ceiling. */
const BodyGradient = ({ id, ceilingDb }: { id: string; ceilingDb: number }): ReactElement => (
    <defs>
        <linearGradient
            id={id}
            gradientUnits="userSpaceOnUse"
            x1={wallX(WALL_MIN_DB)}
            x2={wallX(ceilingDb)}
            y1={0}
            y2={0}
        >
            <stop className="[stop-color:var(--color-device-crust)] [stop-opacity:0.03] [:root.light_&]:[stop-opacity:0.05]" />
            <stop
                offset={1}
                className="[stop-color:var(--color-device-crust)] [stop-opacity:0.34] [:root.light_&]:[stop-opacity:0.42]"
            />
        </linearGradient>
    </defs>
);

/**
 * The last four seconds of output, newest at the top: each row grows from the left to its level, what was
 * shaved off lies past its end, and the ceiling stands as a wall. With Delta on only what was shaved off shows.
 */
export const CrustWallPlot = ({
    feed,
    ceilingDb,
    deltaListen,
}: {
    feed: CrustWallFeed;
    ceilingDb: number;
    deltaListen: boolean;
}): ReactElement => {
    const gradientId = useId();
    const bodyRef = useRef<SVGPathElement>(null);
    const capRef = useRef<SVGPathElement>(null);
    const cutRef = useRef<SVGPathElement>(null);

    useCrustFeedDrawing(feed, function drawRows() {
        const paths = wallPaths(feed.rows());
        bodyRef.current?.setAttribute('d', paths.body);
        capRef.current?.setAttribute('d', paths.cap);
        cutRef.current?.setAttribute('d', paths.cut);
    });

    return (
        <>
            <svg {...CRUST_PLOT_BOX}>
                <BodyGradient id={gradientId} ceilingDb={ceilingDb} />
                <path
                    d={WALL_GRID_PATH}
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    className="stroke-screen-grid forced-colors:stroke-[GrayText]"
                />
                {/* SVG paint is not replaced under forced colours, so each mark names the system colour it takes. */}
                <g visibility={deltaListen ? 'hidden' : 'visible'}>
                    <path
                        ref={bodyRef}
                        data-slot="wall-body"
                        fill={`url(#${gradientId})`}
                        className="forced-colors:fill-[CanvasText] forced-colors:[fill-opacity:0.25]"
                    />
                    <path
                        ref={capRef}
                        data-slot="wall-cap"
                        fill="none"
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                        className="stroke-(--color-device-crust) forced-colors:stroke-[CanvasText]"
                    />
                </g>
                <path
                    ref={cutRef}
                    data-slot="wall-cut"
                    className="fill-screen-reduction [fill-opacity:0.72] forced-colors:fill-[Highlight] forced-colors:[fill-opacity:1] [:root.light_&]:[fill-opacity:0.9]"
                />
                <path
                    data-slot="wall-ceiling"
                    d={ceilingPath(ceilingDb)}
                    fill="none"
                    strokeWidth={1.2}
                    vectorEffect="non-scaling-stroke"
                    className="stroke-text-primary forced-colors:stroke-[CanvasText]"
                />
            </svg>
            <ScaleLabels />
            {deltaListen ? (
                <span className="absolute top-3 left-23 text-foreground">Hearing only what is shaved off</span>
            ) : null}
        </>
    );
};
