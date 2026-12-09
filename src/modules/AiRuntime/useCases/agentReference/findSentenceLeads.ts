import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type getPromptClauses } from './groundingStrategies/getPromptClauses';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { splitClausesAtSentenceMarks } from './splitClausesAtSentenceMarks';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type PromptClauses = ReturnType<typeof getPromptClauses>;

/** The opening clause of a sentence that names a track and gives no instruction ("For Keys, mute."). */
export type SentenceLead = {
    start: number;
    end: number;
    /** Where the lead's own sentence ends: the instructions up to there are the ones it belongs to. */
    sentenceEnd: number;
};

const SENTENCE_BREAK = /[;!?\n]|\.(?!\d)/u;
const COMMA_ONLY = /^\s*,\s*$/u;

function breaksSentence(prompt: string, from: number, to: number): boolean {
    return SENTENCE_BREAK.test(prompt.slice(from, to));
}

function findSentenceEnd(prompt: string, clauses: PromptClauses, index: number): number {
    let end = clauses[index]?.end ?? prompt.length;
    for (const next of clauses.slice(index + 1)) {
        if (breaksSentence(prompt, end, next.start)) {
            break;
        }
        end = next.end;
    }
    return end;
}

/**
 * The clauses that open a sentence on a track name and a comma and state no instruction. Such a lead
 * belongs to the instructions that follow it in its sentence, never to those of another sentence. An
 * exclamation or question mark ends a sentence as a period does, though the clause splitter keeps it.
 */
export function findSentenceLeads(
    prompt: string,
    promptClauses: PromptClauses,
    catalog: GroundingCatalog,
    namesTrack: (text: string) => boolean
): SentenceLead[] {
    const clauses = splitClausesAtSentenceMarks(promptClauses);
    return clauses.flatMap((clause, index) => {
        const previous = clauses[index - 1];
        const next = clauses[index + 1];
        const opensSentence = previous === undefined || breaksSentence(prompt, previous.end, clause.start);
        if (!opensSentence || next === undefined || !COMMA_ONLY.test(prompt.slice(clause.end, next.start))) {
            return [];
        }
        if (resolveClauseActionIntent(clause.masked, catalog) !== null || !namesTrack(clause.text)) {
            return [];
        }
        return [{ start: clause.start, end: clause.end, sentenceEnd: findSentenceEnd(prompt, clauses, index) }];
    });
}
