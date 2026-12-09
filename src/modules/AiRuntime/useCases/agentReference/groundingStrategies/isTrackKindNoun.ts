import { TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { withSingularForm } from './withSingularForm';

/** A kind of track, one or several: "the Strings track", "the bass tracks". */
export function isTrackKindNoun(word: string): boolean {
    return withSingularForm(word).some((form) => TRACK_KIND_NOUNS.has(form));
}
