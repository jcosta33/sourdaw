import { type PromptClause } from './promptScope';
import { readCutOffRemark } from './readCutOffRemark';

const BARE_OR_RELATIVE_PERCENT_CLAUSE_PATTERN =
    /^\s*(?:by|down|up|about|around|roughly|approximately|approx\.?|exactly|just|another|an\s+additional|additional|further|extra)?\s*(?<figure>(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|percentage\s+points?|per[\s-]?cent|pct))(?:\s+(?:quieter|louder|softer|lower|higher|hotter|less|more|down|up|cut|boost|off))?\s*$/iu;

const EXCEPTION_CLAUSE_PATTERN = /^\s*(?:but\s+)?(?:not|except|excluding)\b/iu;

/**
 * When a figure-less level clause is followed (directly or across comma-cut exception clauses such
 * as `, not Drums,`) by a bare or relative percent amount clause (`, 5%`, `, by 5%`, `, by approx. 5%`),
 * returns the quoted percent figure so the linear level call is refused as a percent change.
 *
 * Clauses with an explicit landing connector (`to 50%`, `at 50%`) return `null`.
 */
export function findTrailingBarePercentAmount(
    actionName: string,
    clauses: readonly PromptClause[],
    clauseIndex: number
): string | null {
    if (actionName !== 'setTrackGain' && actionName !== 'setMasterGain') {
        return null;
    }
    for (let index = clauseIndex + 1; index < clauses.length; index += 1) {
        const clause = clauses[index];
        if (clause === undefined) {
            break;
        }
        if (EXCEPTION_CLAUSE_PATTERN.test(clause.masked) || readCutOffRemark(clause) === 'excepts') {
            continue;
        }
        const match = BARE_OR_RELATIVE_PERCENT_CLAUSE_PATTERN.exec(clause.masked);
        return match?.groups?.figure?.trim() ?? null;
    }
    return null;
}
