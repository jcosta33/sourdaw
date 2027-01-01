import { type ReactElement } from 'react';

import { type CrustPatch } from '../../models/CrustPatch';
import { crustBandResponses } from '../helpers/crustBandResponses';
import { CRUST_HIT_FREQUENCIES_HZ, crustHeldFrequency, crustSteppedFrequency } from '../helpers/crustHitMoves';
import { crustBandTakesDb, crustGainDb, crustHitFrame, type CrustHitRun } from '../helpers/crustHitRun';
import {
    CRUST_LAND_SIZE,
    crustLandColumns,
    crustLandFrequency,
    type CrustLandLayout,
    crustLandLayout,
    crustLandPoint,
    crustLandX,
} from '../helpers/crustLandGeometry';
import { crustFrequencyName, crustGainFigure, crustIsTaking, crustLevelDb } from '../helpers/crustPictureLabels';
import { CRUST_FIGURE_CLASS_NAME, CRUST_TAKEN_FIGURE_CLASS_NAME } from '../helpers/crustScreenInk';

import { CrustHitHandle } from './CrustHitHandle';
import { CrustLandBands } from './CrustLandBands';
import { CrustLandSurface } from './CrustLandSurface';
import { CrustScreen } from './CrustScreen';

type CrustLandScreenProps = {
    run: CrustHitRun;
    multiBand: CrustPatch['multiBand'];
    /** The splits that lie on the scale. */
    splitsHz: readonly number[];
    /** Where the hit's handle stands, which the run may trail by a frame. */
    hitHz: number;
    onMoveHit: (frequencyHz: number) => void;
};

/** What lies where the hit is, and what the final stage takes on top of the bands. */
const Readouts = ({
    layout,
    hitHz,
    finalDb,
}: {
    layout: CrustLandLayout;
    hitHz: number;
    finalDb: number;
}): ReactElement => (
    <>
        <text x={16} y={24}>
            Hit
        </text>
        <text x={16} y={40} className={CRUST_FIGURE_CLASS_NAME}>
            {crustFrequencyName(hitHz)}
        </text>
        <text x={layout.width - 16} y={24} textAnchor="end">
            Final stage
        </text>
        <text
            data-slot="final-stage"
            x={layout.width - 16}
            y={40}
            textAnchor="end"
            className={crustIsTaking(finalDb) ? CRUST_TAKEN_FIGURE_CLASS_NAME : CRUST_FIGURE_CLASS_NAME}
        >
            {crustGainFigure(finalDb)}
        </text>
    </>
);

/** The point on the front of the land that the hit's frequency is moved with. */
const FrequencyHandle = ({
    layout,
    run,
    hitHz,
    onMoveHit,
}: {
    layout: CrustLandLayout;
    run: CrustHitRun;
    hitHz: number;
    onMoveHit: (frequencyHz: number) => void;
}): ReactElement => {
    const x = crustLandX(layout, hitHz);
    const response = crustBandResponses(run.splitsHz, run.sampleRate, hitHz);
    const [, y] = crustLandPoint(layout, x, -crustGainDb(run, crustHitFrame(run, 0), response), 0);

    return (
        <>
            <path
                d={`M${x} ${layout.front}V${y}`}
                strokeWidth={1.2}
                className="stroke-text-primary forced-colors:stroke-[CanvasText]"
            />
            <CrustHitHandle
                name="Frequency of the hit"
                hint="Drag to try the hit at another frequency"
                slider={{
                    range: CRUST_HIT_FREQUENCIES_HZ,
                    now: Math.round(hitHz),
                    text: crustFrequencyName(hitHz),
                }}
                point={{ x, y }}
                onStep={(step) => onMoveHit(crustSteppedFrequency(hitHz, step))}
            />
        </>
    );
};

/** The hit's gain over frequency and time, with the bands that catch it underneath on the same scale. */
export const CrustLandScreen = ({ run, multiBand, splitsHz, hitHz, onMoveHit }: CrustLandScreenProps): ReactElement => {
    const atHit = crustHitFrame(run, 0);
    const shown = Array.from(new Set(splitsHz));

    return (
        <CrustScreen
            label="What one hit does to the whole spectrum and how long that lasts, above the bands that catch it"
            role="group"
            fallback={CRUST_LAND_SIZE}
            className="min-h-[200px] flex-1"
            onDrag={(point, size) => onMoveHit(crustHeldFrequency(crustLandFrequency(crustLandLayout(size), point.x)))}
        >
            {(size) => {
                const layout = crustLandLayout(size);
                const columns = crustLandColumns(layout).map((x) => ({
                    x,
                    response: crustBandResponses(run.splitsHz, run.sampleRate, crustLandFrequency(layout, x)),
                }));

                return (
                    <>
                        <CrustLandSurface layout={layout} run={run} columns={columns} splitsHz={shown} />
                        <CrustLandBands
                            layout={layout}
                            columns={columns}
                            multiBand={multiBand}
                            splits={{ all: run.splitsHz, shown }}
                            takesDb={crustBandTakesDb(atHit)}
                        />
                        <Readouts layout={layout} hitHz={hitHz} finalDb={crustLevelDb(atHit.finalGain)} />
                        <FrequencyHandle layout={layout} run={run} hitHz={hitHz} onMoveHit={onMoveHit} />
                    </>
                );
            }}
        </CrustScreen>
    );
};
