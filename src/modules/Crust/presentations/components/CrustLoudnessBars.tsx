import { type ReactElement, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import { formatLoudness, formatTarget } from '../helpers/crustReadouts';
import { type CrustWallFeed } from '../helpers/crustWallFeed';
import { LOUDNESS_FIRST_Y, LOUDNESS_STEP, loudnessPaths, targetPath } from '../helpers/crustWallPaths';
import { CRUST_PLOT_BOX, wallPlace } from '../helpers/crustWallScale';
import { useCrustFeedDrawing } from '../hooks/useCrustFeedDrawing';

/** A bar's value stays left of this level, clear of the readouts beside the bars. */
const VALUE_LIMIT_DB = -2;

const BARS = [
    { name: 'Momentary', field: 'lufsMomentary', underClassName: 'stroke-(--color-part-lavender)' },
    { name: 'Short-term', field: 'lufsShortTerm', underClassName: 'stroke-(--color-part-indigo)' },
    { name: 'Integrated', field: 'lufsIntegrated', underClassName: 'stroke-(--color-part-steel)' },
] as const;

const LoudnessBar = ({
    feed,
    name,
    field,
    underClassName,
    targetLufs,
    y,
}: {
    feed: CrustWallFeed;
    y: number;
    targetLufs: number | null;
} & (typeof BARS)[number]): ReactElement => {
    const underRef = useRef<SVGPathElement>(null);
    const overRef = useRef<SVGPathElement>(null);
    const valueRef = useRef<HTMLSpanElement>(null);

    useCrustFeedDrawing(feed, function drawBar() {
        const lufs = feed.meters()?.[field] ?? Number.NEGATIVE_INFINITY;
        const paths = loudnessPaths(lufs, targetLufs, y);
        underRef.current?.setAttribute('d', paths.under);
        overRef.current?.setAttribute('d', paths.over);
        const value = valueRef.current;
        if (value) {
            value.textContent = formatLoudness(lufs);
            value.style.left = wallPlace(Math.min(lufs, VALUE_LIMIT_DB), 8);
        }
    });

    return (
        <div>
            <svg {...CRUST_PLOT_BOX}>
                <path
                    ref={underRef}
                    data-slot="loudness-under"
                    strokeWidth={4}
                    vectorEffect="non-scaling-stroke"
                    className={cn(
                        underClassName,
                        '[stroke-opacity:0.8] forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:1]'
                    )}
                />
                <path
                    ref={overRef}
                    data-slot="loudness-over"
                    strokeWidth={4}
                    vectorEffect="non-scaling-stroke"
                    className="stroke-screen-reduction forced-colors:stroke-[Highlight]"
                />
            </svg>
            <span className="absolute left-4" style={{ top: y - 7 }}>
                {name}
            </span>
            <span ref={valueRef} className="absolute bg-screen text-foreground" style={{ top: y - 7 }} />
            <span className="sr-only">LUFS</span>
        </div>
    );
};

const TargetWall = ({ targetLufs }: { targetLufs: number }): ReactElement => (
    <div>
        <svg {...CRUST_PLOT_BOX}>
            <path
                data-slot="loudness-target"
                d={targetPath(targetLufs)}
                fill="none"
                strokeWidth={1.2}
                vectorEffect="non-scaling-stroke"
                className="stroke-text-primary forced-colors:stroke-[CanvasText]"
            />
        </svg>
        <span
            className="absolute -translate-x-1/2 whitespace-nowrap"
            style={{ top: LOUDNESS_FIRST_Y + 2 * LOUDNESS_STEP + 12, left: wallPlace(targetLufs) }}
        >
            Target <span className="text-foreground">{formatTarget(targetLufs)}</span>
        </span>
    </div>
);

/** Momentary, short-term and integrated loudness on the wall's ruler, with the chosen target as a second wall. */
export const CrustLoudnessBars = ({
    feed,
    targetLufs,
}: {
    feed: CrustWallFeed;
    /** Null with a custom target, which has no figure to draw. */
    targetLufs: number | null;
}): ReactElement => (
    <>
        {BARS.map((bar, index) => (
            <LoudnessBar
                key={bar.field}
                feed={feed}
                targetLufs={targetLufs}
                y={LOUDNESS_FIRST_Y + index * LOUDNESS_STEP}
                {...bar}
            />
        ))}
        {targetLufs === null ? null : <TargetWall targetLufs={targetLufs} />}
    </>
);
