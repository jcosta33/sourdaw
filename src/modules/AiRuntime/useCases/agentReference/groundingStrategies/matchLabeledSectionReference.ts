import { normalizePromptText } from './normalizePromptText';
import { RATIONALE_BOUNDARY_PATTERN } from './rationaleBoundaryPattern';

export type LabeledSectionReferenceMatch = {
    expectedName: string | null;
    fullLabel: string | null;
};

type MatchLabeledSectionReferenceInput = {
    isReference: boolean;
    rawLabel: string | null;
    readsToClauseEnd: boolean;
    sections: readonly { id: string; name: string }[];
};

/**
 * For an unquoted labeled section reference read before its beat range, try the whole label and each
 * shorter prefix ending at a rationale boundary (longest first) against the sections the project holds.
 * Matching a section past the first rationale word keeps the full name instead of cutting it short;
 * `fullLabel` is set only when the match ran past that first rationale word so callers can quote it.
 */
export function matchLabeledSectionReference({
    isReference,
    rawLabel,
    readsToClauseEnd,
    sections,
}: MatchLabeledSectionReferenceInput): LabeledSectionReferenceMatch | null {
    if (!isReference || readsToClauseEnd || rawLabel === null || /^(?:"|'|“|‘)/u.test(rawLabel.trim())) {
        return null;
    }

    const rationalePattern = new RegExp(RATIONALE_BOUNDARY_PATTERN.source, `${RATIONALE_BOUNDARY_PATTERN.flags}g`);
    const rationaleIndices = Array.from(rawLabel.matchAll(rationalePattern), (match) => match.index);
    const firstRationaleIndex = rationaleIndices[0];
    if (firstRationaleIndex === undefined) {
        return null;
    }

    const candidateEnds = [rawLabel.length, ...rationaleIndices.reverse()];
    for (const endIndex of candidateEnds) {
        const candidate = rawLabel
            .slice(0, endIndex)
            .replace(/[,:;.?!]+$/u, '')
            .trim();
        const normalizedCandidate = normalizePromptText(candidate);
        if (normalizedCandidate.length === 0) {
            continue;
        }

        const matching = sections.filter((section) => normalizePromptText(section.name) === normalizedCandidate);
        if (matching.length > 0) {
            const [soleMatch] = matching;
            return {
                expectedName: matching.length === 1 && soleMatch !== undefined ? soleMatch.name : null,
                fullLabel: endIndex > firstRationaleIndex ? candidate : null,
            };
        }
    }

    return null;
}
