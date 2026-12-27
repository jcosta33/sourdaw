export const ROW_HEIGHT = 20;
export const DISABLED_BAND_OPACITY = 0.4;

/** One row per layer, so a project with no layers has no strip. */
export const getAdjustmentLayerStripHeight = (layerCount: number): number => layerCount * ROW_HEIGHT;
