/**
 * The Signal Flow tab: what plays, in the order the engine runs it, on one screen. Each layer has its own
 * oscillator, warp, filter and voice drive; the effects after the layers are shared. Every cell opens where
 * its part is set.
 */
import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { getEditedLayerIndex, getRenderedLayerCount, layersMayDiffer } from '../../models/FermenterLayerCount';
import { type FermenterPatch } from '../../models/FermenterPatch';

import { SignalFlowCell } from './SignalFlowCell';
import { layerStages, sharedStages, type SignalFlowDestination, type SignalFlowStage } from './signalFlowStages';
import { CellWay, WAY_COLUMNS, WayLine } from './SignalFlowWay';

/** Two columns from 236px of screen, four from 656px: 260 and 680 with the screen's margins. */
const GRID = 'grid auto-rows-fr grid-cols-1 gap-[18px] @min-[14.75rem]/flow:grid-cols-2 @min-[41rem]/flow:grid-cols-4';

/*
 * All rows stand equally high. The layers grow by one share and the two rows of effects by two, each from the
 * height it takes besides its cells: the layers' names and the gaps between their own rows, which are three, one
 * or none with one, two or four columns. The effects have twice as many rows and one gap more.
 */
const ROW_GAPS = '[--flow-gaps:3] @min-[14.75rem]/flow:[--flow-gaps:1] @min-[41rem]/flow:[--flow-gaps:0]';
const LAYERS_SHARE = 'grow basis-[calc(var(--flow-head)+var(--flow-gaps)*18px)]';
const EFFECTS_SHARE = 'grow-[2] basis-[calc((var(--flow-gaps)*2+1)*18px)]';
/** The height of the names, a line for each layer shown. */
const HEADS = ['[--flow-head:24px]', '[--flow-head:48px]', '[--flow-head:72px]', '[--flow-head:96px]'];

/** The chosen layer's cells are the first row; the effects fill the two below it. */
const LAST_ROW = 2;

type CellsProps = {
    label: string;
    stages: readonly SignalFlowStage[];
    firstRow: number;
    className: string;
    onOpen: (destination: SignalFlowDestination) => void;
};

const Cells = ({ label, stages, firstRow, className, onOpen }: CellsProps): ReactElement => (
    <ol aria-label={label} className={cn(GRID, className)}>
        {stages.map((stage, index) => (
            <li key={stage.name} className="relative min-w-0">
                <CellWay
                    row={firstRow + Math.floor(index / WAY_COLUMNS)}
                    column={index % WAY_COLUMNS}
                    lastRow={LAST_ROW}
                />
                <SignalFlowCell stage={stage} onClick={() => onOpen(stage.destination)} />
            </li>
        ))}
    </ol>
);

/**
 * The line down the right margin where the layers are added up: each layer's line runs into it, and it leads
 * on to the effects.
 */
const Sum = ({ top, last }: { top: string; last: boolean }): ReactElement => (
    <WayLine className={cn('-right-1.5 w-px', top, last ? '-bottom-[9px]' : 'bottom-0')} />
);

/** The rail starts at the first line it gathers: a name's middle, or the chosen cells' first line. */
function sumTop(place: number, chosen: boolean): string {
    if (place > 0) {
        return 'top-0';
    }
    return chosen ? 'top-[35px]' : 'top-3';
}

type LayerLinesProps = {
    patch: FermenterPatch;
    onOpen: (destination: SignalFlowDestination) => void;
};

/**
 * One line for each layer that plays. The patch holds the settings of the chosen layer only, so the other lines
 * say their name and nothing else. A chosen layer that does not play stands after them.
 */
const LayerLines = ({ patch, onOpen }: LayerLinesProps): ReactElement => {
    const layerCount = getRenderedLayerCount(patch.numLayers);
    const chosen = getEditedLayerIndex(patch.activeLayer);
    const chosenName = `Layer ${chosen + 1}`;
    const inUse = chosen < layerCount;
    const lines = Array.from({ length: layerCount }, (_, index) => index);
    if (!inUse) {
        lines.push(chosen);
    }
    const summed = lines.length > 1;

    return (
        <ol aria-label="Layers" className={cn('flex flex-col', ROW_GAPS, LAYERS_SHARE, HEADS[lines.length - 1])}>
            {lines.map((index, place) => {
                const name = `Layer ${index + 1}`;
                const sum = summed ? (
                    <Sum top={sumTop(place, index === chosen)} last={place === lines.length - 1} />
                ) : null;

                if (index !== chosen) {
                    return (
                        <li key={name} className="relative flex h-6 shrink-0 items-center gap-2 text-screen-label">
                            <span className="pl-1.5 text-[11px]">{name}</span>
                            <WayLine className="static -mr-1.5 h-px grow" />
                            {sum}
                        </li>
                    );
                }

                return (
                    <li key={name} aria-current={inUse ? 'true' : undefined} className="relative flex grow flex-col">
                        <div className="flex min-h-6 shrink-0 flex-wrap items-start justify-between gap-x-3 text-[11px] leading-[14px]">
                            <span className={cn('pl-1.5', inUse ? 'text-text-primary' : 'text-screen-label')}>
                                {inUse ? name : `${chosenName}, not in use`}
                            </span>
                            {layersMayDiffer(patch.numLayers, patch.activeLayer) ? (
                                <p className="pl-1.5 text-screen-label">
                                    Patch settings may differ from individual layers
                                </p>
                            ) : null}
                        </div>
                        <Cells
                            label={`${name} stages`}
                            stages={layerStages(patch)}
                            firstRow={0}
                            className="grow"
                            onOpen={onOpen}
                        />
                        {sum}
                    </li>
                );
            })}
        </ol>
    );
};

type SignalFlowViewProps = {
    patch: FermenterPatch;
    onOpen: (destination: SignalFlowDestination) => void;
};

export const SignalFlowView = ({ patch, onOpen }: SignalFlowViewProps): ReactElement => (
    <div
        role="group"
        aria-label="Signal flow"
        className={cn(
            'daw-screen @container/flow flex min-w-0 flex-1 shrink-0 flex-col gap-[18px] rounded-[3px] p-3',
            FORCED_EDGE_CLASS_NAME
        )}
    >
        <LayerLines patch={patch} onOpen={onOpen} />
        <Cells
            label="Shared effects"
            stages={sharedStages(patch)}
            firstRow={1}
            className={cn(ROW_GAPS, EFFECTS_SHARE)}
            onOpen={onOpen}
        />
    </div>
);
