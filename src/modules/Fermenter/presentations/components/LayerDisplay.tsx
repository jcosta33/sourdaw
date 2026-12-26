/**
 * The Layers tab's picture of the chosen layer: the Oscillator tab's display, with nothing to press.
 */
import { type ReactElement } from 'react';

import { getEditedLayerIndex, getRenderedLayerCount, layersMayDiffer } from '../../models/FermenterLayerCount';
import { type FermenterPatch } from '../../models/FermenterPatch';

import { OscillatorDisplay } from './OscillatorDisplay';

type LayerDisplayProps = {
    deviceId: string;
    patch: FermenterPatch;
};

export const LayerDisplay = ({ deviceId, patch }: LayerDisplayProps): ReactElement => {
    const inUse = getEditedLayerIndex(patch.activeLayer) < getRenderedLayerCount(patch.numLayers);

    return (
        <div className="flex min-w-0 flex-1 shrink-0 flex-col gap-1.5">
            {layersMayDiffer(patch.numLayers, patch.activeLayer) ? (
                <p className="text-[11px] leading-[13px] text-text-tertiary">
                    Patch settings may differ from individual layers
                </p>
            ) : null}
            <OscillatorDisplay deviceId={deviceId} patch={patch} note={inUse ? undefined : 'not in use'} />
        </div>
    );
};
