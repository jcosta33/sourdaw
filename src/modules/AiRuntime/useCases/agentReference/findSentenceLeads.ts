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

function givesInstruction(clause: PromptClauses[number], catalog: GroundingCatalog): boolean {
    return resolveClauseActionIntent(clause.masked, catalog) !== null;
}

/** Whether the clause continues the one before it as a list that clause introduces ("by 3 dB:\nKeys, Vocals"). */
function continuesIntroducedList(previous: PromptClauses[number] | undefined): boolean {
    return previous !== undefined && previous.masked.trimEnd().endsWith(':');
}

/**
 * The clauses that open a sentence on a track name and a comma and state no instruction. Such a lead
 * belongs to the instructions that follow it in its sentence, never to those of another sentence. An
 * exclamation or question mark ends a sentence as a period does, though the clause splitter keeps it.
 * A line listing tracks after the instruction it continues ("Turn down these tracks by 3 dB:\nKeys,
 * Vocals") owns no instruction in its sentence, so it is no lead.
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
        if (continuesIntroducedList(previous) || givesInstruction(clause, catalog) || !namesTrack(clause.text)) {
            return [];
        }
        const sentenceEnd = findSentenceEnd(prompt, clauses, index);
        const later = clauses.slice(index + 1).filter((laterClause) => laterClause.start <= sentenceEnd);
        if (!later.some((laterClause) => givesInstruction(laterClause, catalog))) {
            return [];
        }
        return [{ start: clause.start, end: clause.end, sentenceEnd }];
    });
}
