/** "insert 2 bars": the count the insertion's own value reads, which is no part of where the gap opens. */
const INSERTED_COUNT_PATTERN = /(\binsert)\s+\d+\s+(?=(?:empty\s+)?bars?\b)/giu;

/** "3/4": the meter a meter change states beside the bar it starts at. */
const STATED_METER_PATTERN = /\s+to\s+\d+\s*\/\s*\d+/giu;

/** "bars 5 to 8" right after the verb: the connector-less form of the range the shared reader knows as "over bars 5 to 8". */
const BARE_BAR_RANGE_PATTERN = /\b(bars?)\s+(?=\d+\s*(?:to|through|-|–)\s*(?:bar\s+)?\d+)/giu;

/**
 * A timeline edit's request text with the figures the edit's own values carry set aside, so the one
 * range the request states can be read by the shared range reader: the bars an insertion adds, the
 * meter a change starts, and bars named right after the verb instead of after a connector. The
 * figures themselves are checked by the value rules.
 */
export function withoutCarriedTimelineEditFigures(text: string): string {
    return text
        .replaceAll(INSERTED_COUNT_PATTERN, '$1 ')
        .replaceAll(STATED_METER_PATTERN, '')
        .replaceAll(BARE_BAR_RANGE_PATTERN, '$1 over bars ');
}
