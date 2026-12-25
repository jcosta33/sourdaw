import { engineCount } from './FermenterEngineCount';
import { engineSelector } from './FermenterEngineSelector';

const MOST_LAYERS = 4;

/** How many layers the engine renders for a stored layer count (`num_layers` in `synth.rs`). */
export function getRenderedLayerCount(numLayers: number): number {
    return engineCount(numLayers, MOST_LAYERS);
}

/** The layer, counted from 0, that the engine edits for a stored `activeLayer` (`active_layer` in `synth.rs`). */
export function getEditedLayerIndex(activeLayer: number): number {
    return engineSelector(activeLayer, MOST_LAYERS - 1);
}
