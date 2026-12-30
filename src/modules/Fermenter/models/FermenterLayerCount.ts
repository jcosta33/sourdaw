import { engineCount } from './FermenterEngineCount';
import { engineSelector } from './FermenterEngineSelector';

const MOST_LAYERS = 4;

/** How many layers the engine renders for a stored layer count (`num_layers` in `synth.rs`). */
export function getRenderedLayerCount(numLayers: number): number {
    return engineCount(numLayers, MOST_LAYERS);
}

/**
 * Whether the patch's settings may not be what every layer plays: more than one layer sounds, or the chosen one
 * does not.
 */
export function layersMayDiffer(numLayers: number, activeLayer: number): boolean {
    const layerCount = getRenderedLayerCount(numLayers);
    return layerCount > 1 || getEditedLayerIndex(activeLayer) >= layerCount;
}

/** The layer, counted from 0, that the engine edits for a stored `activeLayer` (`active_layer` in `synth.rs`). */
export function getEditedLayerIndex(activeLayer: number): number {
    return engineSelector(activeLayer, MOST_LAYERS - 1);
}
