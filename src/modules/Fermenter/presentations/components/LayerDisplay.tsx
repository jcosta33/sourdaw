/**
 * The Layers tab's picture of the chosen layer: the Oscillator tab's display, with nothing to press.
 */
import { type ReactElement } from 'react';

import { getEditedLayerIndex, getRenderedLayerCount } from '../../models/FermenterLayerCount';
import { type FermenterPatch } from '../../models/FermenterPatch';

import { OscillatorDisplay } from './OscillatorDisplay';

type LayerDisplayProps = {
    deviceId: string;
    patch: FermenterPatch;
};

export const LayerDisplay = ({ deviceId, patch }: LayerDisplayProps): ReactElement => {
    const inUse = getEditedLayerIndex(patch.activeLayer) < getRenderedLayerCount(patch.numLayers);

    return <OscillatorDisplay deviceId={deviceId} patch={patch} note={inUse ? undefined : 'not in use'} />;
};
