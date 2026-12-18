import { type ProjectContext } from '../../models/ProjectContext';

import { readExplicitProtections } from './readExplicitProtections';

/** A double quote, straight or curly, which would end the quoted example early ("keep Lead "A" unchanged"). */
const DOUBLE_QUOTE = /["\u201C\u201D]/u;

/**
 * The track name the refusal's restate example shows: the first track, in project order, whose restatement
 * `keep <name> unchanged` the protection reader itself accepts as protecting exactly that track. The reader decides
 * rather than a filter on the name, because what makes a restatement fail is the reader's own reading of it: a name
 * another track or a VCA group shares protects more than one track, a selection phrase ("it"), a closer word
 * ("Unchanged") or trailing punctuation ("Keys!") protects nothing or reads unresolved or unread. A blank name and one
 * holding a double quote are passed over before the reader runs. `undefined` when no track qualifies.
 */
export function readRemedyExampleName(context: ProjectContext): string | undefined {
    return context.tracks.find((track) => {
        if (track.name.trim() === '' || DOUBLE_QUOTE.test(track.name)) {
            return false;
        }
        const reading = readExplicitProtections(`keep ${track.name} unchanged`, context);
        return (
            reading.protectedTrackIds.length === 1 &&
            reading.protectedTrackIds[0] === track.id &&
            reading.protectedControls.length === 0 &&
            reading.unresolved.length === 0 &&
            reading.unreadHeldClauses.length === 0
        );
    })?.name;
}
