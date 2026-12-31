import { type ReactElement, useId } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type BacteriaBand } from '../../models/BacteriaPatch';
import { NAME_COLUMN } from '../helpers/signalPathGrid';
import {
    BAND_COLOUR_CLASS_NAMES,
    type Lane,
    type LaneState,
    laneWords,
    SIGNAL_MODULES,
    type SignalModuleId,
    tileHeight,
} from '../helpers/signalPathLayout';
import { type CellHandlers } from '../hooks/useSignalPathGrid';

import { CELL_FOCUS_CLASS_NAME, SignalPathStation } from './SignalPathStation';

const WORDS_CLASS_NAME = 'absolute left-[10px] whitespace-nowrap';

type NameProps = {
    name: string;
    words: string;
    /** The words' id, which the lane's stations point to as well. */
    wordsId: string;
    chosen: boolean;
    left: number;
    width: number;
    height: number;
    /** The strand's width, which the name and the words stand clear of. */
    thickness: number;
    handlers: CellHandlers;
};

/** The whole lane behind the stations: its name above the strand, its words below. */
export const SignalPathName = ({
    name,
    words,
    wordsId,
    chosen,
    left,
    width,
    height,
    thickness,
    handlers,
}: NameProps): ReactElement => (
    <div role="rowheader">
        <button
            type="button"
            aria-label={name}
            aria-describedby={wordsId}
            aria-current={chosen ? 'true' : undefined}
            className={cn(
                'pointer-events-auto absolute cursor-pointer text-left text-[11px] leading-[14px] tabular-nums',
                CELL_FOCUS_CLASS_NAME
            )}
            style={{ left, width, top: 1, height: height - 2 }}
            {...handlers}
        >
            <span
                className={cn(WORDS_CLASS_NAME, chosen ? 'text-text-primary' : 'text-text-tertiary')}
                style={{ top: height / 2 - thickness / 2 - 18 }}
            >
                {name}
            </span>
            <span
                id={wordsId}
                className={cn(WORDS_CLASS_NAME, 'text-text-tertiary')}
                style={{ top: height / 2 + thickness / 2 + 2 }}
            >
                {words}
            </span>
        </button>
    </div>
);

type SignalPathLaneProps = {
    index: number;
    name: string;
    band: BacteriaBand;
    lane: Lane;
    state: LaneState;
    level: number | undefined;
    /** The lane's strand width. */
    thickness: number;
    start: number;
    width: number;
    columns: readonly number[];
    positions: readonly number[];
    chosen: boolean;
    chosenModule: SignalModuleId | null;
    movedModules: readonly SignalModuleId[];
    cellHandlers: (column: number) => CellHandlers;
};

export const SignalPathLane = ({
    index,
    name,
    band,
    lane,
    state,
    level,
    thickness,
    start,
    width,
    columns,
    positions,
    chosen,
    chosenModule,
    movedModules,
    cellHandlers,
}: SignalPathLaneProps): ReactElement => {
    const height = tileHeight(lane);
    const wordsId = useId();

    return (
        <div
            role="row"
            data-lane={index}
            className={cn('absolute inset-x-0', state === 'live' ? BAND_COLOUR_CLASS_NAMES[index] : null)}
            style={{ top: lane.top, height: lane.height }}
        >
            <SignalPathName
                name={name}
                words={laneWords(state, level)}
                wordsId={wordsId}
                chosen={chosen}
                left={start}
                width={width - start}
                height={lane.height}
                thickness={thickness}
                handlers={cellHandlers(NAME_COLUMN)}
            />
            {SIGNAL_MODULES.map((station, column) =>
                columns.includes(column) ? (
                    <SignalPathStation
                        key={station.id}
                        name={`Band ${index + 1} ${station.label}`}
                        describedBy={state === 'live' ? undefined : wordsId}
                        x={positions[column] ?? 0}
                        top={(lane.height - height) / 2}
                        height={height}
                        on={band[station.flag]}
                        chosen={station.id === chosenModule}
                        moved={movedModules.includes(station.id)}
                        live={state === 'live'}
                        ring={state !== 'unused'}
                        moduleId={station.id}
                        band={band}
                        handlers={cellHandlers(column)}
                    />
                ) : null
            )}
        </div>
    );
};
