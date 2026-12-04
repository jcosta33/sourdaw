import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { findSentenceLeads } from './findSentenceLeads';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { isInLeadSentence } from './isInLeadSentence';
import { namesTrackByName } from './namesTrackByName';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** The clauses of a request, read around the instruction clause a track control answers. */
export type TrackControlLeads = {
    /** The first clause the instruction takes in: its sentence's lead when one precedes it, else itself. */
    firstClauseIndex: number;
    /** Where the leads of every sentence start, which no instruction reads on past. */
    leadStarts: ReadonlySet<number>;
};

/**
 * The leads of the request ("For Keys,") and the first clause the instruction at `instructionIndex` takes
 * in: a lead opens only the instructions of its own sentence, so a later sentence's lead ends this one.
 */
export function readTrackControlLeads({
    catalog,
    clauses,
    context,
    instructionIndex,
    prompt,
}: {
    catalog: GroundingCatalog;
    clauses: ReturnType<typeof getPromptClauses>;
    context: ProjectContext;
    instructionIndex: number;
    prompt: string;
}): TrackControlLeads {
    const maskedClauses = getPromptClauses(prompt, maskQuotedLabels(maskProjectReferences(prompt, context)));
    const leads = findSentenceLeads(prompt, maskedClauses, catalog, (text) => namesTrackByName(text, context));
    const instructionStart = clauses[instructionIndex]?.start ?? 0;
    const own = leads.find((lead) => lead.end <= instructionStart && isInLeadSentence(lead, instructionStart));
    const leadIndex = clauses.findIndex((clause) => clause.start === own?.start);
    return {
        firstClauseIndex: leadIndex < 0 ? instructionIndex : leadIndex,
        leadStarts: new Set(leads.map((lead) => lead.start)),
    };
}
