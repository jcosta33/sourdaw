import { engineCount } from './FermenterEngineCount';

const MOST_LAYERS = 4;

/** How many layers the engine renders for a stored layer count (`num_layers` in `synth.rs`). */
export function getRenderedLayerCount(numLayers: number): number {
    return engineCount(numLayers, MOST_LAYERS);
}
