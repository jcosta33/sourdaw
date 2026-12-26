export const TIMELINE_MINIMAP_MIN_HEIGHT = 28;
export const TIMELINE_MINIMAP_DEFAULT_HEIGHT = TIMELINE_MINIMAP_MIN_HEIGHT;
export const TIMELINE_MINIMAP_MAX_HEIGHT = 160;
/** The height on screen of a strip stored at the minimum: the song's shape alone. */
export const TIMELINE_MINIMAP_COMPACT_HEIGHT = 18;

export function normalizeTimelineMinimapHeight(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return TIMELINE_MINIMAP_DEFAULT_HEIGHT;
    }

    const rounded = Math.round(value);
    if (rounded < TIMELINE_MINIMAP_MIN_HEIGHT) {
        return TIMELINE_MINIMAP_MIN_HEIGHT;
    }
    if (rounded > TIMELINE_MINIMAP_MAX_HEIGHT) {
        return TIMELINE_MINIMAP_MAX_HEIGHT;
    }
    return rounded;
}

/** The height the strip takes on screen for a stored height. Taller ones show as they are stored. */
export function getTimelineMinimapDisplayHeight(storedHeight: unknown): number {
    const height = normalizeTimelineMinimapHeight(storedHeight);
    if (height === TIMELINE_MINIMAP_MIN_HEIGHT) {
        return TIMELINE_MINIMAP_COMPACT_HEIGHT;
    }
    return height;
}
