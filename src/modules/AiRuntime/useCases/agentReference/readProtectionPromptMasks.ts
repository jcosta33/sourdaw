import { type ProjectContext } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';

import { blankRanges } from './blankRanges';
import { protectionCandidates } from './protectionCandidates';
import { refinementRequestReading } from './refinementRequestReading';

/**
 * The request as the protection reader reads it: the project references it names (an unquoted reserved selection
 * phrase outranks a display name it overlaps), the request with those references blanked, that text with quoted text
 * blanked too, and the request with only quoted text blanked.
 */
export function readProtectionPromptMasks(
    prompt: string,
    context: ProjectContext,
    reservedSelection: RegExp
): {
    blanked: string;
    masked: string;
    references: ReturnType<typeof refinementRequestReading.references>;
    scanned: string;
} {
    const candidates = [
        ...refinementRequestReading.candidates(context),
        ...protectionCandidates.extraCandidates(context),
    ];
    const scanned = scanPromptQuotedText(prompt).maskedText;
    const reservedSelections = Array.from(scanned.matchAll(reservedSelection), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
    }));
    const references = refinementRequestReading
        .references(prompt, candidates)
        .filter(
            (reference) =>
                !reservedSelections.some(
                    (selection) => reference.start < selection.end && reference.end > selection.start
                )
        );
    const blanked = blankRanges(prompt, references);
    // Every scanner span and string slice uses UTF16 offsets, including the two units of an astral character.
    const masked = blanked
        .split('')
        .map((character, index) => (scanned[index] === prompt[index] ? character : ' '))
        .join('');
    return { blanked, masked, references, scanned };
}
