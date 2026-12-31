import { type ReactElement } from 'react';

import { type BacteriaCrossoverMode, type BacteriaRoutingMode } from '../../models/BacteriaPatch';
import { bandCentreY } from '../helpers/signalPathCrossover';
import {
    BAND_COLOUR_CLASS_NAMES,
    BOX_HEIGHT,
    type Lane,
    laneOf,
    type LaneState,
    type LaneStrand,
    midSideFork,
    serialReturn,
    strandEnd,
    strandStart,
} from '../helpers/signalPathLayout';

import { SignalPathCurves } from './SignalPathCrossover';
import { SignalPathStrand } from './SignalPathStrand';

const RETURN_CLASS_NAME = 'fill-none stroke-choice-idle forced-colors:stroke-[CanvasText]';

type Route = { routing: BacteriaRoutingMode; width: number; isLast: boolean; centre: number };

/** The strand along its lane; in Parallel it first comes in from the crossover. */
function strandPath(lane: Lane, { routing, width, isLast, centre }: Route): string {
    const along = `M${strandStart(routing)} ${lane.middle}H${strandEnd(routing, width, isLast)}`;
    if (routing !== 'parallel') {
        return along;
    }
    const from = centre.toFixed(1);
    return `M178 ${from}C212 ${from} 206 ${lane.middle} 240 ${lane.middle}${along}`;
}

type DrawnLaneProps = {
    index: number;
    lane: Lane;
    route: Route;
    state: LaneState;
    strand: LaneStrand;
    chosen: boolean;
};

const DrawnLane = ({ index, lane, route, state, strand, chosen }: DrawnLaneProps): ReactElement => (
    <g data-lane={index} className={state === 'live' || strand.passing ? BAND_COLOUR_CLASS_NAMES[index] : undefined}>
        {state === 'unused' ? null : (
            <SignalPathStrand
                d={strandPath(lane, route)}
                width={strand.width}
                state={strand.passing ? 'live' : state}
                chosen={chosen}
            />
        )}
        {route.routing === 'serial' && !route.isLast ? (
            <path
                data-serial-return=""
                d={serialReturn(lane, route.width)}
                className={RETURN_CLASS_NAME}
                strokeWidth={1.2}
            />
        ) : null}
    </g>
);

/** The split into mid and side, drawn only where both of its lanes are. */
function midSidePath(routing: BacteriaRoutingMode, laneCount: number): string | null {
    if (routing !== 'mid-side' || laneCount < 2) {
        return null;
    }
    return midSideFork(laneOf(laneCount, 0), laneOf(laneCount, 1));
}

type SignalPathDrawingProps = {
    width: number;
    routing: BacteriaRoutingMode;
    states: readonly LaneState[];
    strands: readonly LaneStrand[];
    corners: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
    correctedLinear: boolean;
    chosenBand: number;
    onChooseBand: (band: number) => void;
};

/** Everything behind the buttons: the chosen lane's ground, the crossover and the strands. */
export const SignalPathDrawing = ({
    width,
    routing,
    states,
    strands,
    corners,
    slope,
    crossoverType,
    correctedLinear,
    chosenBand,
    onChooseBand,
}: SignalPathDrawingProps): ReactElement => {
    const laneCount = states.length;
    const chosenLane = chosenBand < laneCount ? laneOf(laneCount, chosenBand) : null;
    const playing = states.map((state) => state === 'live');
    const start = strandStart(routing);
    const fork = midSidePath(routing, laneCount);

    return (
        <svg aria-hidden="true" focusable="false" width={width} height={BOX_HEIGHT} className="absolute inset-0">
            {chosenLane ? (
                <rect
                    x={start - 6}
                    y={chosenLane.top + 1}
                    width={width - start + 6}
                    height={chosenLane.height - 2}
                    className="fill-choice-fill-hover"
                />
            ) : null}
            {routing === 'parallel' ? (
                <SignalPathCurves
                    bandCount={laneCount}
                    frequencies={corners}
                    slope={slope}
                    crossoverType={crossoverType}
                    correctedLinear={correctedLinear}
                    chosenBand={chosenBand}
                    playing={playing}
                    onChooseBand={onChooseBand}
                />
            ) : null}
            {states.map((state, index) => {
                const isLast = index === laneCount - 1;
                const centre = bandCentreY(corners, laneCount, index);
                return (
                    <DrawnLane
                        key={BAND_COLOUR_CLASS_NAMES[index]}
                        index={index}
                        lane={laneOf(laneCount, index)}
                        route={{ routing, width, isLast, centre }}
                        state={state}
                        strand={strands[index] ?? { width: 0, passing: false }}
                        chosen={index === chosenBand}
                    />
                );
            })}
            {fork === null ? null : <path data-fork="" d={fork} className={RETURN_CLASS_NAME} strokeWidth={1.2} />}
        </svg>
    );
};
