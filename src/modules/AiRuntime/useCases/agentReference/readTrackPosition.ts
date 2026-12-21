import { hasNumericTrackPositionSyntax, NUMERIC_TRACK_POSITION_SYNTAX } from './hasNumericTrackPositionSyntax';
import { ORDINAL_WORDS } from './positionWords';

/** A reference to an object by its position: "the first track", "the second one", "track 2". */
const POSITION_REFERENCE = new RegExp(
    String.raw`\b(?:the\s+)?(?:(?:${ORDINAL_WORDS.join('|')}|last|final|next|previous|\d+(?:st|nd|rd|th))\s+(?:audio\s+|midi\s+|bus\s+|folder\s+)?(?:tracks?|ones?|channels?|buses|bus|clips?)|tracks?\s+\d+)\b`,
    'iu'
);
const POSITION_REFERENCES = new RegExp(POSITION_REFERENCE.source, 'giu');
const NUMERIC_TRACK_POSITIONS = new RegExp(NUMERIC_TRACK_POSITION_SYNTAX.source, 'giu');

/** The first phrase in the text referring to an object by its position, which names it as a name does. */
function readTrackPosition(text: string): string | undefined {
    return POSITION_REFERENCE.exec(text)?.[0];
}

/** Whether the text states a position in any form the position readers read: "the second track", "track 2", "#2". */
function statesTrackPosition(text: string): boolean {
    return readTrackPosition(text) !== undefined || hasNumericTrackPositionSyntax(text);
}

/** The text with every position it states blanked, so the words beside them can be read. */
function blankTrackPositions(text: string): string {
    return text.replaceAll(NUMERIC_TRACK_POSITIONS, ' ').replaceAll(POSITION_REFERENCES, ' ');
}

export const trackPositions = {
    read: readTrackPosition,
    states: statesTrackPosition,
    blank: blankTrackPositions,
} as const;
