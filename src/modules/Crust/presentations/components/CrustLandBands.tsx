import { type ReactElement } from 'react';

import { type CrustPatch } from '../../models/CrustPatch';
import { type CrustComplex, crustMagnitude } from '../helpers/crustBandResponses';
import {
    CRUST_LAND_MARGIN,
    crustBandFigureSpot,
    crustBandSpans,
    type CrustLandLayout,
    crustLandMarks,
    crustLinePath,
    type CrustPoint,
} from '../helpers/crustLandGeometry';
import {
    crustBandColour,
    crustBandsName,
    crustFrequencyName,
    crustGainFigure,
    crustIsTaking,
    crustLevelDb,
} from '../helpers/crustPictureLabels';
import { CRUST_FIGURE_CLASS_NAME, CRUST_LINE_CLASS_NAME } from '../helpers/crustScreenInk';

/** How far down the bands' part of the screen reaches. */
const BAND_DEPTH_DB = 40;

type LandColumn = { x: number; response: CrustComplex[] };

/** What one band passes across the scale, as points of the screen. */
function bandCurve(layout: CrustLandLayout, columns: readonly LandColumn[], band: number): CrustPoint[] {
    const perDb = (layout.bandBase - layout.bandTop) / BAND_DEPTH_DB;

    return columns.flatMap(({ x, response }) =>
        response.slice(band, band + 1).map((passed): CrustPoint => {
            const under = Math.min(BAND_DEPTH_DB, -crustLevelDb(crustMagnitude(passed)));
            return [x, layout.bandTop + under * perDb];
        })
    );
}

/** The frequency figures along the foot, the splits brighter than the round ones. */
const FrequencyMarks = ({
    layout,
    splitsHz,
}: {
    layout: CrustLandLayout;
    splitsHz: readonly number[];
}): ReactElement => (
    <>
        {crustLandMarks(layout, splitsHz).map((mark) => (
            <text
                key={mark.hz}
                data-split={mark.isSplit}
                x={mark.x}
                y={layout.bandBase + 17}
                textAnchor="middle"
                className={mark.isSplit ? CRUST_FIGURE_CLASS_NAME : undefined}
            >
                {crustFrequencyName(mark.hz)}
            </text>
        ))}
    </>
);

type Band = { takeDb: number; colour: string; points: CrustPoint[] };

/** Each band's figure, where it has the most room. A band with no stretch on the scale has none. */
const BandTakes = ({
    layout,
    bands,
    columns,
    splitsHz,
}: {
    layout: CrustLandLayout;
    bands: readonly Band[];
    columns: readonly LandColumn[];
    splitsHz: readonly number[];
}): ReactElement => {
    const curves = bands.map((band) => band.points.map(([, y]) => y));
    const columnXs = columns.map((column) => column.x);
    const spans = crustBandSpans(layout, splitsHz);

    return (
        <>
            {bands.map((band, index) => {
                const span = spans[index];
                if (span === undefined || span[1] - span[0] < 1) {
                    return null;
                }
                const spot = crustBandFigureSpot(layout, curves, columnXs, span);

                return (
                    <text
                        key={band.colour}
                        data-slot="band-take"
                        x={spot.x}
                        y={spot.y}
                        textAnchor="middle"
                        className={CRUST_FIGURE_CLASS_NAME}
                    >
                        {crustGainFigure(band.takeDb)}
                    </text>
                );
            })}
        </>
    );
};

/** The bands on the land's own frequency scale, each with the most it takes from the hit. */
export const CrustLandBands = ({
    layout,
    columns,
    multiBand,
    splits,
    takesDb,
}: {
    layout: CrustLandLayout;
    columns: readonly LandColumn[];
    multiBand: CrustPatch['multiBand'];
    /** Every split the engine makes, and those of them that lie on the scale, each once. */
    splits: { all: readonly number[]; shown: readonly number[] };
    /** The most each band takes, lowest first. */
    takesDb: readonly number[];
}): ReactElement => {
    const bands = takesDb.map((takeDb, band) => ({
        takeDb,
        colour: crustBandColour(band, takesDb.length),
        points: bandCurve(layout, columns, band),
    }));
    const floor = `L${layout.width - CRUST_LAND_MARGIN} ${layout.bandBase}H${CRUST_LAND_MARGIN}Z`;

    return (
        <>
            <g role="img" aria-label={crustBandsName(multiBand, splits.shown)}>
                {bands.map((band) => {
                    const line = crustLinePath(band.points);
                    const isCatching = crustIsTaking(band.takeDb);

                    return (
                        <g key={band.colour} data-slot="band" data-catching={isCatching}>
                            <path
                                d={`${line}${floor}`}
                                fill={band.colour}
                                opacity={isCatching ? 0.3 : 0.14}
                                className="forced-colors:fill-none"
                            />
                            <path
                                d={line}
                                fill="none"
                                stroke={band.colour}
                                strokeWidth={isCatching ? 1.8 : 1.3}
                                className={isCatching ? 'forced-colors:stroke-[Highlight]' : CRUST_LINE_CLASS_NAME}
                            />
                        </g>
                    );
                })}
            </g>
            <BandTakes layout={layout} bands={bands} columns={columns} splitsHz={splits.all} />
            <FrequencyMarks layout={layout} splitsHz={splits.shown} />
        </>
    );
};
