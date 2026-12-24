/**
 * The layer keys and engine keys at the head of the Oscillator tab.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';

import { ENGINE_NAMES } from '../../models/FermenterPatch';

const LAYER_INDEXES = [0, 1, 2, 3];

type LayerKeyProps = {
    index: number;
    chosen: boolean;
    inUse: boolean;
    onChoose: (index: number) => void;
};

/** A layer that is not in use keeps its place in the tab order, so that its reason can be read. */
const LayerKey = ({ index, chosen, inUse, onChoose }: LayerKeyProps): ReactElement => {
    const number = index + 1;
    const name = `Layer ${number}`;

    if (inUse) {
        return (
            <Button
                type="button"
                variant="segment"
                size="panel-segment"
                aria-label={name}
                aria-pressed={chosen}
                onClick={() => onChoose(index)}
            >
                {number}
            </Button>
        );
    }

    return (
        <DeviceControlReason reason={`${name} is not in use. Add it on the Layers tab.`}>
            {(reasonId) => (
                // The reason's wrapper is what the key slot holds, so the slot's key corner is passed on from here.
                <div className="flex *:flex-auto *:rounded-[3px]">
                    <Button
                        type="button"
                        variant="segment"
                        size="panel-segment"
                        aria-label={name}
                        aria-pressed={chosen}
                        aria-disabled
                        aria-describedby={reasonId}
                    >
                        <span className="text-choice/40 forced-colors:text-[GrayText]! [:root.light_&]:text-choice/50">
                            {number}
                        </span>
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
    const layersMayDiffer = numLayers > 1 || activeLayer >= numLayers;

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
                                inUse={index < numLayers}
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
