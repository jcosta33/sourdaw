import { type SentenceLead } from './findSentenceLeads';

/** Whether the instruction clause starting at `clauseStart` sits in the sentence the lead opens. */
export function isInLeadSentence(lead: SentenceLead, clauseStart: number): boolean {
    return clauseStart >= lead.start && clauseStart <= lead.sentenceEnd;
}
