/** Any numeric "track N" or "tracks N ..." syntax, whether or not the position resolves or is integral. */
const NUMERIC_TRACK_POSITION_SYNTAX = /\btracks?\s+\d+\b/iu;

/** Whether the text contains numeric track position syntax such as "track 99", "track 0", or "track 1.5". */
export function hasNumericTrackPositionSyntax(text: string): boolean {
    return NUMERIC_TRACK_POSITION_SYNTAX.test(text);
}
