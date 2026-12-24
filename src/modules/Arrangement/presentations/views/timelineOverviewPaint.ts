/** The tokens the overview strip draws with, in one place so their contrast can be measured. */
export const TIMELINE_OVERVIEW_PAINT = {
    ground: '--color-bg-well',
    /** A clip's strength on the tall strip: the least that gives 3:1 in dark. Light gets there at no strength. */
    clip: { alpha: 0.8 },
    /** Close in tone to the ground: the shape is context, not a control. */
    shape: { token: '--color-text-tertiary', alpha: 0.2 },
    /** The view frame: a 1px line, quiet until pointed at or dragged, round a ground lighter than the strip. */
    frame: { rest: '--color-choice-idle', bright: '--color-text-secondary', ground: '--color-timeline-overview-view' },
} as const;
