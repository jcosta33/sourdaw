import { findAgentReferenceNameSpans } from './findAgentReferenceNameSpans';
import { STATED_NAME_FORMS } from './readStatedNaming';

/** Whether the text states the phrase as whole words, in either number. */
export function statesPhrase(masked: string, phrase: string): boolean {
    return findAgentReferenceNameSpans(masked, phrase, STATED_NAME_FORMS, []).length > 0;
}
