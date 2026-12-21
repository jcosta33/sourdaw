import { type ProjectContext } from '../../../models/ProjectContext';

import { MASKED_REFERENCE_PATTERN, maskProjectReferences, PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { maskQuotedLabels } from './maskQuotedLabels';

const CLIP_PREFIX = 'clip';

/** Masking keeps every character in place, so the readers' offsets into the masked text match the prompt's. */
function assertSameLength(prompt: string, masked: string): void {
    if (prompt.length !== masked.length) {
        throw new Error(`Chord prompt masking changed the prompt length from ${prompt.length} to ${masked.length}`);
    }
}

/**
 * The masking writes a clip name as the word `clip` followed by one glyph for each further character, so a
 * clip named "Gsus" reads as the bare word `clip`, an argument word. A prefix over a prompt span that is not
 * literally the word "clip" is a name, so it is written as glyphs like every other masked name.
 */
function maskClipNamePrefixes(prompt: string, masked: string): string {
    assertSameLength(prompt, masked);
    return masked.replaceAll(MASKED_REFERENCE_PATTERN, (reference: string, offset: number) => {
        const isNamePrefix =
            reference.startsWith(CLIP_PREFIX) &&
            prompt.slice(offset, offset + CLIP_PREFIX.length).toLowerCase() !== CLIP_PREFIX;
        if (!isNamePrefix) {
            return reference;
        }
        return PROJECT_REFERENCE_MASK_GLYPH.repeat(CLIP_PREFIX.length) + reference.slice(CLIP_PREFIX.length);
    });
}

/** The prompt as the chord readers see the text around a chord: quotations and project names masked. */
export function maskChordPrompt(prompt: string, context: ProjectContext): string {
    return maskQuotedLabels(maskClipNamePrefixes(prompt, maskProjectReferences(prompt, context)));
}
