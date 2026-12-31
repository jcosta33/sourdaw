import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';
import { engineCrossovers } from '../helpers/signalPathCrossover';
import {
    BOX_HEIGHT,
    laneStates,
    midSideNotes,
    narrowBelow,
    SIGNAL_MODULES,
    stationX,
} from '../helpers/signalPathLayout';

import { SignalPathHandles } from './SignalPathCrossover';
import { SignalPathDrawing } from './SignalPathDrawing';
import { SignalPathGrid, type SignalPathGridProps } from './SignalPathGrid';
import { SignalPathNarrow } from './SignalPathNarrow';

const SCREEN_CLASS_NAME = cn(
    'daw-screen relative shrink-0 overflow-clip rounded-[3px] select-none',
    '[--strand-mix:68%] [:root.light_&]:[--strand-mix:80%]',
    FORCED_EDGE_CLASS_NAME
);

type SignalPathProps = Omit<SignalPathGridProps, 'states' | 'positions' | 'levels'> & {
    /** Each band's measured level in dB, kept apart from the settings because it changes many times a second. */
    levels: readonly number[];
    bandCount: number;
    crossoverFrequencies: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
    bypassed: boolean;
    /** All the corners as the engine holds them once corner `index` is written. */
    onCrossoverChange: (index: number, frequencies: number[]) => void;
    onCrossoverGestureEnd: () => void;
};

export const SignalPath = ({
    bands,
    bandCount,
    crossoverFrequencies,
    slope,
    crossoverType,
    bypassed,
    onCrossoverChange,
    onCrossoverGestureEnd,
    ...grid
}: SignalPathProps): ReactElement => {
    const { width, routing, levels, chosenBand, onChooseBand } = grid;
    const shown = bands.slice(0, bandCount);
    const states = laneStates({ bands: shown, routing, bypassed });
    const corners = engineCrossovers(crossoverFrequencies);
    const notes = midSideNotes(routing, shown).map((note) => <p key={note}>{note}</p>);

    if (width < narrowBelow(routing)) {
        return (
            <div className={SCREEN_CLASS_NAME} style={{ width }}>
                <SignalPathNarrow
                    {...grid}
                    bands={shown}
                    states={states}
                    corners={corners}
                    slope={slope}
                    crossoverType={crossoverType}
                    onCrossoverChange={onCrossoverChange}
                    onCrossoverGestureEnd={onCrossoverGestureEnd}
                />
                <div className="px-2 pb-2 text-[11px] leading-[14px] text-text-tertiary">{notes}</div>
            </div>
        );
    }

    const positions = SIGNAL_MODULES.map((_, column) => stationX(routing, width, column));

    return (
        <div className={SCREEN_CLASS_NAME} style={{ width, height: BOX_HEIGHT }}>
            <SignalPathDrawing
                width={width}
                routing={routing}
                states={states}
                levels={levels}
                corners={corners}
                slope={slope}
                crossoverType={crossoverType}
                chosenBand={chosenBand}
                onChooseBand={onChooseBand}
            />
            <div aria-hidden="true" className="absolute inset-x-0 top-[11px] text-[11px] leading-[14px]">
                {SIGNAL_MODULES.map((station, column) => (
                    <span
                        key={station.id}
                        className="absolute w-[60px] -translate-x-1/2 text-center text-text-tertiary"
                        style={{ left: positions[column] }}
                    >
                        {station.label}
                    </span>
                ))}
            </div>
            <div className="pointer-events-none absolute top-[3px] left-4 text-[11px] leading-[14px] text-text-tertiary">
                {notes}
            </div>
            <SignalPathGrid {...grid} bands={shown} states={states} positions={positions} />
            {routing === 'parallel' ? (
                <SignalPathHandles
                    frequencies={corners}
                    bandCount={shown.length}
                    onChange={onCrossoverChange}
                    onGestureEnd={onCrossoverGestureEnd}
                />
            ) : null}
        </div>
    );
};
