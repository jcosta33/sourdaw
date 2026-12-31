import { type ReactElement } from 'react';

import { type CrustPatch } from '../../models/CrustPatch';
import { type CrustComplex, crustMagnitude } from '../helpers/crustBandResponses';
import {
    CRUST_LAND_MARGIN,
    crustBandFigureSpot,
    crustBandSpans,
    type CrustLandLayout,
    crustLandMarks,
    crustLandX,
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
import {
    CRUST_FIGURE_CLASS_NAME,
    CRUST_HALO_CLASS_NAME,
    CRUST_LINE_CLASS_NAME,
    CRUST_SPLIT_CLASS_NAME,
    CRUST_UNDERLAY_CLASS_NAME,
} from '../helpers/crustScreenInk';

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
        <g className={CRUST_HALO_CLASS_NAME}>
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
        </g>
    );
};

/**
 * The bands' fills, and over all of them each split's foot and each band's curve. Every underlay is drawn before
 * any line, so that no underlay breaks a line.
 */
const BandShapes = ({
    layout,
    bands,
    splitsHz,
}: {
    layout: CrustLandLayout;
    bands: readonly Band[];
    splitsHz: readonly number[];
}): ReactElement => {
    const floor = `L${layout.width - CRUST_LAND_MARGIN} ${layout.bandBase}H${CRUST_LAND_MARGIN}Z`;
    const feet = splitsHz.map((hz) => ({
        hz,
        line: `M${crustLandX(layout, hz).toFixed(1)} ${layout.bandTop}V${layout.bandBase}`,
    }));
    const curves = bands.map((band) => {
        const isCatching = crustIsTaking(band.takeDb);

        return {
            colour: band.colour,
            line: crustLinePath(band.points),
            isCatching,
            width: isCatching ? 1.8 : 1.3,
        };
    });

    return (
        <>
            {curves.map((curve) => (
                <path
                    key={curve.colour}
                    data-slot="band-fill"
                    d={`${curve.line}${floor}`}
                    fill={curve.colour}
                    opacity={curve.isCatching ? 0.3 : 0.14}
                    className="forced-colors:fill-none"
                />
            ))}
            <g data-slot="underlays" fill="none" className={CRUST_UNDERLAY_CLASS_NAME}>
                {feet.map((foot) => (
                    <path key={foot.hz} d={foot.line} strokeWidth={3} />
                ))}
                {curves.map((curve) => (
                    <path key={curve.colour} d={curve.line} strokeWidth={curve.width + 2} />
                ))}
            </g>
            {feet.map((foot) => (
                <path key={foot.hz} data-slot="split-foot" d={foot.line} className={CRUST_SPLIT_CLASS_NAME} />
            ))}
            {curves.map((curve) => (
                <path
                    key={curve.colour}
                    data-slot="band"
                    data-catching={curve.isCatching}
                    d={curve.line}
                    fill="none"
                    stroke={curve.colour}
                    strokeWidth={curve.width}
                    className={curve.isCatching ? 'forced-colors:stroke-[Highlight]' : CRUST_LINE_CLASS_NAME}
                />
            ))}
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

    return (
        <>
            <g role="img" aria-label={crustBandsName(multiBand, splits.shown)}>
                <BandShapes layout={layout} bands={bands} splitsHz={splits.shown} />
            </g>
            <BandTakes layout={layout} bands={bands} columns={columns} splitsHz={splits.all} />
            <FrequencyMarks layout={layout} splitsHz={splits.shown} />
        </>
    );
};
