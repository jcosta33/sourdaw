/**
 * Any numeric track position syntax — e.g. "track 99", "track #99", "track 1.5", "track 0",
 * "2nd track", "99th track", "2nd folder track", or standalone "#99" — whether or not the position
 * resolves or is integral.
 */
export const NUMERIC_TRACK_POSITION_SYNTAX =
    /\btracks?\s+#?\d+\b|\b\d+(?:st|nd|rd|th)\s+(?:audio\s+|midi\s+|bus\s+|folder\s+)?tracks?\b|(?:^|[\s,(])(?<!\b(?:bars?|beats?|clips?|markers?|measures?|notes?|presets?|sections?)\s)#\d+\b/iu;

/** Whether the text contains numeric track position syntax such as "track 99", "track #99", "2nd track", or "#99". */
export function hasNumericTrackPositionSyntax(text: string): boolean {
    return NUMERIC_TRACK_POSITION_SYNTAX.test(text);
}
