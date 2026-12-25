const AMBIGUOUS_WORDED_LEVEL_TARGET_MATCHER =
    /\b(?:to|at)\s+(?:the\s+)?(?:max|maximum|full)(?:\s+(?:volume|level|gain))?\b(?!\s*(?:%|percent|per[\s-]?cent|pct|\d))/iu;

/**
 * The ambiguous worded level target phrase ("to max", "at max", "to maximum", "at maximum",
 * "to full") stated in the scope, or `null` when none is present.
 *
 * A track fader has headroom above unity (+6 dB), so "max" / "maximum" / "full" names no single
 * linear gain value. Phrases followed by an explicit figure ("to a full 100%") are excluded.
 */
export function hasAmbiguousWordedLevelTarget(maskedScope: string): string | null {
    return AMBIGUOUS_WORDED_LEVEL_TARGET_MATCHER.exec(maskedScope)?.[0] ?? null;
}
