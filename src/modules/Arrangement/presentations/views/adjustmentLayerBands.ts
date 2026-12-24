/** Where a layer row's bands stand, and what that leaves free for the row's keys and name. */

import type { AdjustmentLayer, AdjustmentRegion } from '../../stores/adjustmentLayer';

/** The keys lie over this much of the row's right end. */
export const LAYER_KEYS_WIDTH = 72;

/** The name's padding and about a short word: a narrower band has no room for a letter. */
const MIN_NAME_BAND_WIDTH = 40;

// Sentinel used to render a full-range band for layers without explicit regions.
// Frozen because it is a shared singleton: any path that writes to a region's
// startBeat/endBeat would otherwise mutate this object for every layer.
// Exported for the freeze regression test.
export const EMPTY_RANGE_SENTINEL: AdjustmentRegion = Object.freeze({
    id: '__sentinel__',
    startBeat: 0,
    endBeat: 200,
    blend: 1,
    fadeInBeats: 0,
    fadeOutBeats: 0,
});
export const DEFAULT_FULL_RANGE_REGION: readonly AdjustmentRegion[] = Object.freeze([EMPTY_RANGE_SENTINEL]);

export type RegionDragPreview = { regionId: string; startBeat: number; endBeat: number };

export type LayerBand = {
    region: AdjustmentRegion;
    /** The beats as drawn, a drag preview's while one is live. */
    liveRegion: { startBeat: number; endBeat: number };
    left: number;
    width: number;
    isInView: boolean;
};

type LaneView = {
    pixelsPerBeat: number;
    scrollX: number;
    /** Measured width of the lane, 0 until it is measured. */
    laneWidth: number;
    dragPreview: RegionDragPreview | null;
};

const readLiveBeats = (region: AdjustmentRegion, view: LaneView): LayerBand['liveRegion'] => {
    const { dragPreview, laneWidth, scrollX, pixelsPerBeat } = view;
    // No regions means the whole song, so the band runs to the lane's right end once that is measured.
    if (region === EMPTY_RANGE_SENTINEL && laneWidth > 0) {
        return { startBeat: region.startBeat, endBeat: (laneWidth + scrollX) / pixelsPerBeat };
    }
    if (dragPreview && dragPreview.regionId === region.id) {
        return { startBeat: dragPreview.startBeat, endBeat: dragPreview.endBeat };
    }
    return { startBeat: region.startBeat, endBeat: region.endBeat };
};

const readRightBound = (laneWidth: number): number => (laneWidth > 0 ? laneWidth : Infinity);

export const computeLayerBands = (layer: AdjustmentLayer, view: LaneView): LayerBand[] => {
    const regions = layer.regions.length > 0 ? layer.regions : DEFAULT_FULL_RANGE_REGION;
    const rightBound = readRightBound(view.laneWidth);
    return regions.map((region) => {
        const liveRegion = readLiveBeats(region, view);
        const left = liveRegion.startBeat * view.pixelsPerBeat - view.scrollX;
        const width = Math.max(4, (liveRegion.endBeat - liveRegion.startBeat) * view.pixelsPerBeat);
        const isInView = left + width > 0 && left < rightBound;
        return { region, liveRegion, left, width, isInView };
    });
};

/** Whether a drawn region reaches into the keys' space. The whole-song band counts as free space. */
export const isKeySpaceCovered = (bands: LayerBand[], laneWidth: number): boolean => {
    if (laneWidth <= 0) {
        return false;
    }
    return bands.some(
        ({ region, left, width }) =>
            region !== EMPTY_RANGE_SENTINEL && left < laneWidth && left + width > laneWidth - LAYER_KEYS_WIDTH
    );
};

/** The part of the first band in view that has room for the layer's name, or none. */
export const findNameSpan = (bands: LayerBand[], laneWidth: number): { left: number; width: number } | null => {
    const rightBound = readRightBound(laneWidth);
    const spans = bands
        .filter((band) => band.isInView)
        .sort((first, second) => first.left - second.left)
        .map((band) => {
            const left = Math.max(0, band.left);
            return { left, width: Math.min(rightBound, band.left + band.width) - left };
        });
    return spans.find((span) => span.width >= MIN_NAME_BAND_WIDTH) ?? null;
};
