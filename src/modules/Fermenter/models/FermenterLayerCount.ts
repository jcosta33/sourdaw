const MOST_LAYERS = 4;

/**
 * How many layers the engine renders for a stored layer count: truncated, and kept within 1 to 4 (`num_layers`
 * in `synth.rs`). A saved project's count is read back as written, so it can be any finite number.
 */
export function getRenderedLayerCount(numLayers: number): number {
    return Math.min(MOST_LAYERS, Math.max(1, Math.trunc(numLayers)));
}
