import { hasBareRootPosition } from './hasBareRootPosition';
import { hasChordVocabulary } from './hasChordVocabulary';
import { hasUnlabelledQuotation } from './hasUnlabelledQuotation';
import { resolvesToPlannedCommand } from './resolvesToPlannedCommand';

/** A word that points back at something already said, or counts or orders what was added. */
const POINTING_WORD =
    /\b(?:it|them|those|that|this|one|first|second|last|previous|next|another|both|each|every|same|other)\b/iu;

/** The name a command gives what it creates ("named Chords") is a label, never a chord request. */
function withoutNames(segment: string): string {
    return segment.replaceAll(/\b(?:named|called|titled)\s+\S+/giu, ' ');
}

/**
 * The ways a segment can hide chord intent behind the command it opens. The segment is owned by that
 * command only when none of them fires anywhere in it. Add a test here to close a new gap for every
 * reader at once.
 */
const HIDES_CHORD_INTENT: readonly ((segment: string) => boolean)[] = [
    (segment) => hasChordVocabulary(withoutNames(segment)),
    (segment) => hasBareRootPosition(withoutNames(segment)),
    (segment) => POINTING_WORD.test(segment),
    hasUnlabelledQuotation,
];

/**
 * Whether another command owns the whole segment: it resolves to a command other than a chord add,
 * the batch holds a call of that command, and nothing in the segment, past its opening words, talks of
 * a chord, a position, something already added or quoted text.
 */
export function isOwnedByOtherCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    return (
        resolvesToPlannedCommand(segment, plannedActionNames) &&
        !HIDES_CHORD_INTENT.some((hidesChordIntent) => hidesChordIntent(segment))
    );
}
