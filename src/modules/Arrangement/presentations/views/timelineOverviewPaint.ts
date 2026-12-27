/** The tokens the overview strip draws with, in one place so their contrast can be measured. */
export const TIMELINE_OVERVIEW_PAINT = {
    ground: '--color-bg-well',
    /**
     * A clip on the tall strip. Dark draws the lifted colour at the least strength that gives 3:1. The
     * pale grounds need it at full strength with some text colour mixed in.
     */
    clip: {
        alpha: '--timeline-overview-clip-alpha',
        ink: '--color-text-primary',
        inkShare: '--timeline-overview-clip-ink-share',
    },
    /** Close in tone to the ground: the shape is context, not a control. */
    shape: { token: '--color-text-tertiary', alpha: 0.2 },
    /** The view frame: a 1px line round a ground lighter than the strip. Only light brightens it under the pointer. */
    frame: {
        rest: '--color-timeline-overview-frame',
        bright: '--color-timeline-overview-frame-bright',
        ground: '--color-timeline-overview-view',
    },
} as const;
