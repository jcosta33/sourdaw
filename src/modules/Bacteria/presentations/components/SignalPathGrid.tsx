import { type ReactElement } from 'react';

import { type BacteriaBand, type BacteriaRoutingMode } from '../../models/BacteriaPatch';
import { gridRows } from '../helpers/signalPathGrid';
import {
    BAND_COLOUR_CLASS_NAMES,
    laneName,
    laneOf,
    type LaneState,
    type LaneStrand,
    SIGNAL_MODULES,
    type SignalModuleId,
    strandStart,
} from '../helpers/signalPathLayout';
import { useSignalPathGrid } from '../hooks/useSignalPathGrid';

import { SignalPathLane } from './SignalPathLane';

export type SignalPathGridProps = {
    width: number;
    routing: BacteriaRoutingMode;
    bands: readonly BacteriaBand[];
    states: readonly LaneState[];
    strands: readonly LaneStrand[];
    levels: readonly number[];
    positions: readonly number[];
    chosenBand: number;
    chosenModule: SignalModuleId;
    movedModules: readonly { band: number; module: SignalModuleId }[];
    onChooseBand: (band: number) => void;
    onChooseStation: (band: number, module: SignalModuleId) => void;
};

/** The names and stations of every band, as one grid the arrows walk. */
export const SignalPathGrid = ({
    width,
    routing,
    bands,
    states,
    strands,
    levels,
    positions,
    chosenBand,
    chosenModule,
    movedModules,
    onChooseBand,
    onChooseStation,
}: SignalPathGridProps): ReactElement => {
    const rows = gridRows(bands, states);
    const chosenColumn = SIGNAL_MODULES.findIndex((station) => station.id === chosenModule);
    const { gridRef, cellHandlers } = useSignalPathGrid(rows, { band: chosenBand, column: chosenColumn });

    const choose = (band: number, column: number): void => {
        const station = SIGNAL_MODULES[column];
        if (station) {
            onChooseStation(band, station.id);
            return;
        }
        onChooseBand(band);
    };

    return (
        <div ref={gridRef} role="grid" aria-label="Signal path" className="pointer-events-none absolute inset-0">
            {bands.map((band, index) => {
                const name = laneName(routing, index);
                const moved = movedModules.filter((entry) => entry.band === index);
                return (
                    <SignalPathLane
                        key={BAND_COLOUR_CLASS_NAMES[index]}
                        index={index}
                        name={name}
                        band={band}
                        lane={laneOf(bands.length, index)}
                        state={states[index] ?? 'unused'}
                        level={levels[index]}
                        thickness={strands[index]?.width ?? 0}
                        start={strandStart(routing)}
                        width={width}
                        columns={rows[index] ?? []}
                        positions={positions}
                        chosen={index === chosenBand}
                        chosenModule={index === chosenBand ? chosenModule : null}
                        movedModules={moved.map((entry) => entry.module)}
                        cellHandlers={(column) => cellHandlers({ band: index, column }, () => choose(index, column))}
                    />
                );
            })}
        </div>
    );
};
