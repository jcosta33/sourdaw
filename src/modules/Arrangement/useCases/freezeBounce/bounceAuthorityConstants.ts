/** User-facing warning when a bounce aborts because its captured source changed mid-render. */
export const BOUNCE_SOURCE_CHANGED_MESSAGE = 'Bounce cancelled because its source changed during rendering.';

/** Commit-validation rejection reason when a bounce source or runtime fact changed before commit. */
export const BOUNCE_SOURCE_CHANGED_REASON = 'Bounce source changed while rendering';

/** Prefix for post-mutation document validation failures when the bounced output diverges from expectations. */
export const BOUNCE_OUTPUT_MISMATCH_PREFIX = 'Bounce output differs from its captured publication: ';
