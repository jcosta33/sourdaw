/**
 * The layer keys and engine keys at the head of the Oscillator tab.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { getRenderedLayerCount } from '../../models/FermenterLayerCount';
import { ENGINE_NAMES } from '../../models/FermenterPatch';

const LAYER_INDEXES = [0, 1, 2, 3];

type LayerKeyProps = {
    index: number;
    chosen: boolean;
    inUse: boolean;
    onChoose: (index: number) => void;
};

/**
 * A layer that is not in use keeps its place in the tab order, so that its reason can be read. One tree serves
 * both states, so a focused key keeps the focus when the layer count changes.
 */
const LayerKey = ({ index, chosen, inUse, onChoose }: LayerKeyProps): ReactElement => {
    const number = index + 1;
    const name = `Layer ${number}`;

    return (
        <DeviceControlReason reason={inUse ? null : `${name} is not in use. Add it on the Layers tab.`}>
            {(reasonId) => (
                // The reason's wrapper is what the key slot holds, so the slot's key corner is passed on from here.
                <div className="flex *:flex-auto *:rounded-[3px]">
                    <Button
                        type="button"
                        variant="segment"
                        size="panel-segment"
                        aria-label={name}
                        aria-pressed={chosen}
                        aria-disabled={inUse ? undefined : true}
                        aria-describedby={reasonId}
                        onClick={inUse ? () => onChoose(index) : undefined}
                        // Set from the state rather than an `aria-disabled:` variant, whose transparent hover
                        // would outrank the chosen key's fill.
                        className={cn(!inUse && 'cursor-default', !inUse && !chosen && 'hover:bg-transparent')}
                    >
                        {inUse ? (
                            number
                        ) : (
                            <span className="text-choice/40 forced-colors:text-[GrayText]! [:root.light_&]:text-choice/50">
                                {number}
                            </span>
                        )}
                    </Button>
                </div>
            )}
        </DeviceControlReason>
    );
};

type EngineRowProps = {
    activeLayer: number;
    numLayers: number;
    engine: number;
    onLayerChange: (layer: number) => void;
    onEngineChange: (engine: number) => void;
};

export const EngineRow = ({
    activeLayer,
    numLayers,
    engine,
    onLayerChange,
    onEngineChange,
}: EngineRowProps): ReactElement => {
    const layerCount = getRenderedLayerCount(numLayers);
    const layersMayDiffer = layerCount > 1 || activeLayer >= layerCount;

    return (
        <div role="group" aria-label="Oscillator edit context" className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-start gap-2.5">
                <div className="min-w-0 max-w-full shrink-0">
                    <DawKeySlot size="panel" role="group" aria-label="Layer">
                        {LAYER_INDEXES.map((index) => (
                            <LayerKey
                                key={index}
                                index={index}
                                chosen={activeLayer === index}
                                inUse={index < layerCount}
                                onChoose={onLayerChange}
                            />
                        ))}
                    </DawKeySlot>
                </div>
                {/* Grows from the keys' own width, so the group goes under the layers before it squeezes them. */}
                <div className="min-w-0 grow">
                    <DawKeySlot size="panel" role="group" aria-label="Oscillator engine">
                        {ENGINE_NAMES.map((name, index) => (
                            <Button
                                key={name}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                aria-pressed={engine === index}
                                onClick={() => onEngineChange(index)}
                            >
                                {name}
                            </Button>
                        ))}
                    </DawKeySlot>
                </div>
            </div>
            {layersMayDiffer ? (
                <p className="text-[11px] leading-[13px] text-text-tertiary">
                    Patch settings may differ from individual layers
                </p>
            ) : null}
        </div>
    );
};
