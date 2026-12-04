import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { findSentenceLeads, type SentenceLead } from './findSentenceLeads';
import { type getPromptClauses } from './groundingStrategies/getPromptClauses';
import { isInLeadSentence } from './isInLeadSentence';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type PromptClauses = ReturnType<typeof getPromptClauses>;

/**
 * The leads ("For Keys,") of every sentence but the one the instruction at `instructionStart` sits in:
 * each belongs to its own sentence's instructions, so it is no evidence for this one's.
 */
export function findForeignSentenceLeads(
    request: { prompt: string; clauses: PromptClauses },
    catalog: GroundingCatalog,
    namesTrack: (text: string) => boolean,
    instructionStart: number
): SentenceLead[] {
    return findSentenceLeads(request.prompt, request.clauses, catalog, namesTrack).filter(
        (lead) => !isInLeadSentence(lead, instructionStart)
    );
}
