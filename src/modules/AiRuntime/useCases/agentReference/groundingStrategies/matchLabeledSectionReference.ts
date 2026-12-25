import { normalizePromptText } from './normalizePromptText';
import { RATIONALE_BOUNDARY_PATTERN } from './rationaleBoundaryPattern';

export type LabeledSectionReferenceMatch = {
    expectedName: string | null;
    fullLabel: string | null;
};

/**
 * For an unquoted labeled section reference read before its beat range, try the whole label and each
 * shorter prefix ending at a rationale boundary (longest first) against the sections the project holds.
 * Matching a section past the first rationale word keeps the full name instead of cutting it short;
 * `fullLabel` is set only when the match ran past that first rationale word so callers can quote it.
 */
export function matchLabeledSectionReference(
    rawName: string,
    sections: readonly { id: string; name: string }[]
): LabeledSectionReferenceMatch | null {
    const rationalePattern = new RegExp(RATIONALE_BOUNDARY_PATTERN.source, `${RATIONALE_BOUNDARY_PATTERN.flags}g`);
    const rationaleIndices = [...rawName.matchAll(rationalePattern)].map((match) => match.index);
    const firstRationaleIndex = rationaleIndices[0];
    if (firstRationaleIndex === undefined) {
        return null;
    }

    const candidateEnds = [rawName.length, ...rationaleIndices.reverse()];
    for (const endIndex of candidateEnds) {
        const candidate = rawName
            .slice(0, endIndex)
            .replace(/[,:;.?!]+$/u, '')
            .trim();
        const normalizedCandidate = normalizePromptText(candidate);
        if (normalizedCandidate.length === 0) {
            continue;
        }

        const matching = sections.filter((section) => normalizePromptText(section.name) === normalizedCandidate);
        if (matching.length > 0) {
            return {
                expectedName: matching.length === 1 ? matching[0]!.name : null,
                fullLabel: endIndex > firstRationaleIndex ? candidate : null,
            };
        }
    }

    return null;
}
