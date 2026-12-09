import { type getPromptClauses } from './groundingStrategies/getPromptClauses';

type PromptClauses = ReturnType<typeof getPromptClauses>;

const SENTENCE_MARKS = /[!?]+/gu;

/**
 * The clauses with each also cut where an exclamation or question mark ends a sentence inside it, read
 * on its masked text so a mark inside a name or quotation cuts nothing. The clause splitter leaves those
 * marks inside a clause; a sentence lead reads them as the sentence ends they are.
 */
export function splitClausesAtSentenceMarks(clauses: PromptClauses): PromptClauses {
    return clauses.flatMap((clause) => {
        const pieces: PromptClauses = [];
        let pieceStart = 0;
        const cuts = Array.from(clause.masked.matchAll(SENTENCE_MARKS), (mark) => ({
            start: mark.index,
            end: mark.index + mark[0].length,
        }));
        for (const cut of [...cuts, { start: clause.masked.length, end: clause.masked.length }]) {
            if (clause.text.slice(pieceStart, cut.start).trim().length > 0) {
                pieces.push({
                    start: clause.start + pieceStart,
                    end: clause.start + cut.start,
                    masked: clause.masked.slice(pieceStart, cut.start),
                    text: clause.text.slice(pieceStart, cut.start),
                });
            }
            pieceStart = cut.end;
        }
        return pieces;
    });
}
