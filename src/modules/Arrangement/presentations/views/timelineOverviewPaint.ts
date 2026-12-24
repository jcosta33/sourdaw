/** The tokens the overview strip draws with, in one place so their contrast can be measured. */
export const TIMELINE_OVERVIEW_PAINT = {
    ground: '--color-bg-well',
    /** Close in tone to the ground: the shape is context, not a control. */
    shape: { token: '--color-text-tertiary', alpha: 0.2 },
    /** The view frame: a full-strength 1px edge around a very light fill. */
    frame: { token: '--color-text-secondary', fillAlpha: 0.06 },
} as const;
