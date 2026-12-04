import { type ProjectContext } from '../../../models/ProjectContext';

import { escapeRegExp } from './escapeRegExp';
import { maskProjectReferences, PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

/**
 * The text with every name the batch gives a new object blanked, one glyph per character. A name is the
 * object's own text, so a word inside it ("Skip It", "Oops Pad") is no cue that withdraws or corrects
 * what the request states.
 */
export function maskStatedNames(text: string, statedNames: readonly string[]): string {
    const characters = text.split('');
    for (const name of statedNames.filter((candidate) => candidate.length > 0)) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of text.matchAll(pattern)) {
            characters.fill(PROJECT_REFERENCE_MASK_GLYPH, match.index, match.index + match[0].length);
        }
    }
    return characters.join('');
}

/** The text with every project object's name and every stated new name blanked. */
export function maskObjectNames(text: string, context: ProjectContext, statedNames: readonly string[]): string {
    return maskStatedNames(maskProjectReferences(text, context), statedNames);
}
