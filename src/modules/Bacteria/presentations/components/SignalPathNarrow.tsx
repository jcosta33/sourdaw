import { type ReactElement, useId } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';
import { gridRows, moveInWrappedRow, NAME_COLUMN } from '../helpers/signalPathGrid';
import {
    BAND_COLOUR_CLASS_NAMES,
    BOX_HEIGHT,
    laneName,
    type LaneState,
    type LaneStrand,
    laneWords,
    SIGNAL_MODULES,
} from '../helpers/signalPathLayout';
import { type CellHandlers, useSignalPathGrid } from '../hooks/useSignalPathGrid';

import { SignalPathCurves, SignalPathHandles } from './SignalPathCrossover';
import { type SignalPathGridProps } from './SignalPathGrid';
import { SignalPathName } from './SignalPathLane';
import { SignalPathStation } from './SignalPathStation';
import { SignalPathStrand } from './SignalPathStrand';

const HEADER_HEIGHT = 48;
const CELL_WIDTH = 55;
const TILE_HEIGHT = 34;
/** Puts the first tile's edge under the band's name. */
const CELL_SHIFT = 7;
/** The band's name and the corner labels share this left edge. */
const NAME_LEFT = 10;
/** What stays clear right of the curves for the corners' dots. */
const CURVE_MARGIN = 16;

type NarrowLaneProps = Omit<SignalPathGridProps, 'positions'>;

type NarrowHeaderProps = {
    width: number;
    band: number;
    name: string;
    words: string;
    wordsId: string;
    state: LaneState;
    strand: LaneStrand;
    handlers: CellHandlers;
};

/** The chosen band's name and level words over its strand. */
const NarrowHeader = ({
    width,
    band,
    name,
    words,
    wordsId,
    state,
    strand,
    handlers,
}: NarrowHeaderProps): ReactElement => (
    <div className="relative col-span-full" style={{ height: HEADER_HEIGHT, width }}>
        <svg
            aria-hidden="true"
            focusable="false"
            width={width}
            height={HEADER_HEIGHT}
            className={strand.passing ? BAND_COLOUR_CLASS_NAMES[band] : undefined}
        >
            {state === 'unused' ? null : (
                <SignalPathStrand
                    d={`M0 ${HEADER_HEIGHT / 2}H${width}`}
                    width={strand.width}
                    state={strand.passing ? 'live' : state}
                    chosen
                />
            )}
        </svg>
        <SignalPathName
            name={name}
            words={words}
            wordsId={wordsId}
            chosen
            left={0}
            width={width}
            height={HEADER_HEIGHT}
            thickness={strand.width}
            handlers={handlers}
        />
    </div>
);

/** The chosen band's lane, whose stations wrap to the width. */
const NarrowLane = ({
    width,
    routing,
    bands,
    states,
    strands,
    levels,
    chosenBand,
    chosenModule,
    movedModules,
    onChooseBand,
    onChooseStation,
}: NarrowLaneProps): ReactElement => {
    const band = bands[chosenBand];
    const state = states[chosenBand] ?? 'unused';
    const columns = gridRows(bands, states)[chosenBand] ?? [];
    const chosenColumn = SIGNAL_MODULES.findIndex((station) => station.id === chosenModule);
    // Five and four, or three by three, so every row has the same columns.
    const perRow = width >= CELL_SHIFT + 5 * CELL_WIDTH ? 5 : 3;
    const chosenCell = { band: 0, column: chosenColumn };
    const { gridRef, cellHandlers } = useSignalPathGrid([columns], chosenCell, moveInWrappedRow(perRow));
    const wordsId = useId();

    return (
        <div ref={gridRef} role="grid" aria-label="Signal path">
            <div
                role="row"
                data-lane={chosenBand}
                className={cn('grid pb-2', state === 'live' ? BAND_COLOUR_CLASS_NAMES[chosenBand] : null)}
                style={{ gridTemplateColumns: `repeat(${perRow}, ${CELL_WIDTH}px)` }}
            >
                <NarrowHeader
                    width={width}
                    band={chosenBand}
                    name={laneName(routing, chosenBand)}
                    words={laneWords(state, levels[chosenBand])}
                    wordsId={wordsId}
                    state={state}
                    strand={strands[chosenBand] ?? { width: 0, passing: false }}
                    handlers={cellHandlers({ band: 0, column: NAME_COLUMN }, () => onChooseBand(chosenBand))}
                />
                {SIGNAL_MODULES.map((station, column) =>
                    band && columns.includes(column) ? (
                        <div key={station.id} className="relative h-[52px]" style={{ left: CELL_SHIFT }}>
                            <span
                                aria-hidden="true"
                                className="absolute inset-x-0 text-center text-[11px] leading-[14px] text-text-tertiary"
                            >
                                {station.label}
                            </span>
                            <SignalPathStation
                                name={`Band ${chosenBand + 1} ${station.label}`}
                                describedBy={state === 'live' ? undefined : wordsId}
                                x={CELL_WIDTH / 2}
                                top={16}
                                height={TILE_HEIGHT}
                                on={band[station.flag]}
                                chosen={station.id === chosenModule}
                                moved={movedModules.some(
                                    (entry) => entry.band === chosenBand && entry.module === station.id
                                )}
                                live={state === 'live'}
                                ring={state !== 'unused'}
                                moduleId={station.id}
                                band={band}
                                handlers={cellHandlers({ band: 0, column }, () =>
                                    onChooseStation(chosenBand, station.id)
                                )}
                            />
                        </div>
                    ) : null
                )}
            </div>
        </div>
    );
};

type SignalPathNarrowProps = NarrowLaneProps & {
    corners: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
    correctedLinear: boolean;
    onCrossoverChange: (index: number, frequency: number) => void;
    onCrossoverCommit: () => void;
    onCrossoverCancel: () => void;
};

/** The crossover above the chosen band's lane, its curves as wide as the screen. */
export const SignalPathNarrow = ({
    corners,
    slope,
    crossoverType,
    correctedLinear,
    onCrossoverChange,
    onCrossoverCommit,
    onCrossoverCancel,
    ...lane
}: SignalPathNarrowProps): ReactElement => {
    const { routing, bands, states, chosenBand, onChooseBand } = lane;
    const shownBand = chosenBand < bands.length ? chosenBand : 0;
    const playing = states.map((state) => state === 'live');
    const { width } = lane;
    const peakX = width - CURVE_MARGIN;

    return (
        <>
            {routing === 'parallel' ? (
                <div className="relative" style={{ width, height: BOX_HEIGHT }}>
                    <svg aria-hidden="true" focusable="false" width={width} height={BOX_HEIGHT}>
                        <SignalPathCurves
                            bandCount={bands.length}
                            frequencies={corners}
                            slope={slope}
                            crossoverType={crossoverType}
                            correctedLinear={correctedLinear}
                            chosenBand={shownBand}
                            playing={playing}
                            peakX={peakX}
                            onChooseBand={onChooseBand}
                        />
                    </svg>
                    <SignalPathHandles
                        frequencies={corners}
                        bandCount={bands.length}
                        labelLeft={NAME_LEFT}
                        peakX={peakX}
                        onChange={onCrossoverChange}
                        onCommit={onCrossoverCommit}
                        onCancel={onCrossoverCancel}
                    />
                </div>
            ) : null}
            <NarrowLane {...lane} chosenBand={shownBand} />
        </>
    );
};
