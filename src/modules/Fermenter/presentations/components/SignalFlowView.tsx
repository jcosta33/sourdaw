/**
 * The Signal Flow tab: what plays, in the order the engine runs it, as keys that open where each part is set.
 * Each layer has its own oscillator, warp, filter and voice drive; the effects after the layers are shared.
 */
import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import {
    FERMENTER_EFFECT_NAMES,
    FERMENTER_EFFECTS,
    fermenterEffectState,
    type FermenterEffect,
} from '../../models/FermenterEffectChain';
import { oscillatorEngine } from '../../models/FermenterEngineSelector';
import { filterModelName } from '../../models/FermenterFilterType';
import { getEditedLayerIndex, getRenderedLayerCount } from '../../models/FermenterLayerCount';
import { ENGINE_NAMES, WARP_MODE_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { appliedWarp } from '../../models/FermenterWarp';

/** Where a stage is set. */
export type SignalFlowDestination = { section: 'osc' | 'filter' } | { section: 'fx'; effect: FermenterEffect };

type Stage = {
    name: string;
    state: string;
    on: boolean;
    destination: SignalFlowDestination;
};

function effectStage(effect: FermenterEffect, patch: FermenterPatch): Stage {
    const { label, on } = fermenterEffectState(effect, patch);
    return { name: FERMENTER_EFFECT_NAMES[effect], state: label, on, destination: { section: 'fx', effect } };
}

/** What each layer's voices run through before the layers are summed. */
function layerStages(patch: FermenterPatch): Stage[] {
    const warp = appliedWarp(patch.warpMode, patch.warpAmount);
    return [
        {
            name: 'Oscillator',
            state: ENGINE_NAMES[oscillatorEngine(patch.oscEngine)] ?? ENGINE_NAMES[0],
            on: true,
            destination: { section: 'osc' },
        },
        {
            name: 'Warp',
            state: WARP_MODE_NAMES[warp?.mode ?? 0] ?? WARP_MODE_NAMES[0],
            on: warp !== null,
            destination: { section: 'osc' },
        },
        { name: 'Filter', state: filterModelName(patch.filterModel), on: true, destination: { section: 'filter' } },
        effectStage('voice', patch),
    ];
}

function sharedStages(patch: FermenterPatch): Stage[] {
    return FERMENTER_EFFECTS.filter((effect) => effect !== 'voice').map((effect) => effectStage(effect, patch));
}

type StageRowProps = {
    label: string;
    stages: readonly Stage[];
    onOpen: (destination: SignalFlowDestination) => void;
};

/**
 * Stages left to right, wrapping onto further rows. Every stage carries the line that leads into it, and the list
 * starts that line's width outside the clipped box, so the first stage of each row shows none.
 */
const StageRow = ({ label, stages, onOpen }: StageRowProps): ReactElement => (
    <div className="-m-0.5 min-w-0 overflow-clip p-0.5">
        <ol aria-label={label} className="-ml-2.5 flex flex-wrap gap-y-1.5">
            {stages.map((stage) => (
                <li key={stage.name} className="flex items-center">
                    <span
                        aria-hidden="true"
                        data-flow-line
                        className="mx-0.5 h-px w-1.5 shrink-0 bg-control-rail-edge forced-colors:bg-[CanvasText]"
                    />
                    <Button
                        type="button"
                        variant="bare"
                        size="bare"
                        aria-label={`${stage.name}, ${stage.state}, open`}
                        onClick={() => onOpen(stage.destination)}
                        className={cn(
                            // A quiet block at rest; the pointer lays the hover fill over it.
                            'h-9 w-[72px] flex-col gap-0 rounded-[3px] px-1 font-[450]',
                            'bg-choice-fill hover:bg-[linear-gradient(var(--color-choice-fill-hover),var(--color-choice-fill-hover))]',
                            'forced-colors:border forced-colors:border-[ButtonBorder] forced-colors:focus-visible:-outline-offset-2',
                            stage.on ? 'text-text-primary' : 'text-text-tertiary'
                        )}
                    >
                        <span className="text-[11px] leading-[14px]">{stage.name}</span>
                        <span className="font-mono text-[11px] leading-[13px] tabular-nums">{stage.state}</span>
                    </Button>
                </li>
            ))}
        </ol>
    </div>
);

type LayerLinesProps = {
    patch: FermenterPatch;
    onOpen: (destination: SignalFlowDestination) => void;
};

/**
 * One line for each layer that plays. The patch holds the settings of the chosen layer only, so the other lines
 * say their name and nothing else. A chosen layer that does not play has a line of its own after them.
 */
const LayerLines = ({ patch, onOpen }: LayerLinesProps): ReactElement => {
    const layerCount = getRenderedLayerCount(patch.numLayers);
    const chosen = getEditedLayerIndex(patch.activeLayer);
    const chosenName = `Layer ${chosen + 1}`;
    const layersMayDiffer = layerCount > 1 || chosen >= layerCount;

    return (
        <div className="flex min-w-0 flex-col gap-1.5">
            <ol aria-label="Layers" className="flex min-w-0 flex-col gap-1.5">
                {Array.from({ length: layerCount }, (_, index) => {
                    const name = `Layer ${index + 1}`;

                    return index === chosen ? (
                        <li key={name} aria-current="true" className="flex min-h-7 flex-wrap items-center gap-x-2">
                            <span className="w-12 shrink-0 text-[11px] text-text-primary">{name}</span>
                            <StageRow label={`${name} stages`} stages={layerStages(patch)} onOpen={onOpen} />
                        </li>
                    ) : (
                        <li key={name} className="flex min-h-7 items-center text-[11px] text-text-tertiary">
                            {name}
                        </li>
                    );
                })}
                {chosen >= layerCount ? (
                    <li className="flex min-h-7 flex-wrap items-center gap-x-2">
                        <span className="text-[11px] text-text-tertiary">{`${chosenName}, not in use`}</span>
                        <StageRow label={`${chosenName} stages`} stages={layerStages(patch)} onOpen={onOpen} />
                    </li>
                ) : null}
            </ol>
            {layersMayDiffer ? (
                <p className="text-[11px] leading-[13px] text-text-tertiary">
                    Patch settings may differ from individual layers
                </p>
            ) : null}
        </div>
    );
};

type SignalFlowViewProps = {
    patch: FermenterPatch;
    onOpen: (destination: SignalFlowDestination) => void;
};

export const SignalFlowView = ({ patch, onOpen }: SignalFlowViewProps): ReactElement => (
    <div role="group" aria-label="Signal flow" className="flex min-w-0 flex-col gap-[18px]">
        <LayerLines patch={patch} onOpen={onOpen} />
        <StageRow label="Shared effects" stages={sharedStages(patch)} onOpen={onOpen} />
    </div>
);
