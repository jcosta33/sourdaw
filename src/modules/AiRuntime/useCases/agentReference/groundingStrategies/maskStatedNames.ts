import { findStatedNameSpans } from './findStatedNameSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

/**
 * The text with every stated new-object name blanked at the quoted or naming slot where the request
 * states it ("Skip It", "Oops Pad", "Forget That"), one glyph per character, leaving any trailing
 * standalone retraction cue outside that slot unmasked.
 */
export function maskStatedNames(text: string, statedNames: readonly string[]): string {
    const characters = text.split('');
    for (const name of statedNames) {
        for (const span of findStatedNameSpans(text, name)) {
            characters.fill(PROJECT_REFERENCE_MASK_GLYPH, span.from, span.end);
        }
    }
    return characters.join('');
}
