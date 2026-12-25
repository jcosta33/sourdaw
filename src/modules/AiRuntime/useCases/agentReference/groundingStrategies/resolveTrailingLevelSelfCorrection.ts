import { type PromptClause } from './promptScope';

const LEVEL_VALUE_SOURCE = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|percentage\s+points?|per[\s-]?cent|pct|d\s?b)`;
const COURTESY_TAIL_SOURCE = String.raw`(?:\s+(?:please|thanks|thank\s+you))?`;
const CUE_WORDS_SOURCE = String.raw`(?:no\s+wait|no|wait|sorry|actually|make\s+that|i\s+mean|rather)`;
const CUE_ONLY_PATTERN = new RegExp(String.raw`^\s*(?:no\s+wait|no|wait|sorry|actually)\s*$`, 'iu');
const VALUE_ONLY_PATTERN = new RegExp(
    String.raw`^\s*(?:to|at)?\s*(?<figure>${LEVEL_VALUE_SOURCE})${COURTESY_TAIL_SOURCE}\s*$`,
    'iu'
);
const CONNECTOR_VALUE_ONLY_PATTERN = new RegExp(
    String.raw`^\s*(?:to|at)\s+(?<figure>${LEVEL_VALUE_SOURCE})${COURTESY_TAIL_SOURCE}\s*$`,
    'iu'
);
const CUE_AND_VALUE_PATTERN = new RegExp(
    String.raw`^\s*${CUE_WORDS_SOURCE}\s+(?:to|at)?\s*(?<figure>${LEVEL_VALUE_SOURCE})${COURTESY_TAIL_SOURCE}\s*$`,
    'iu'
);

const TRAILING_FIGURE_PATTERN = new RegExp(String.raw`(?:\s+(?:to|at))?\s*${LEVEL_VALUE_SOURCE}\s*$`, 'iu');

function readCorrectionStep(
    clauses: readonly PromptClause[],
    index: number
): { figure: string; nextIndex: number } | null {
    const current = clauses[index];
    if (current === undefined) {
        return null;
    }
    const inlineMatch = CUE_AND_VALUE_PATTERN.exec(current.masked);
    if (inlineMatch?.groups?.figure !== undefined) {
        return { figure: inlineMatch.groups.figure.trim(), nextIndex: index + 1 };
    }
    const next = clauses[index + 1];
    if (next !== undefined && CUE_ONLY_PATTERN.test(current.masked)) {
        const valueMatch = VALUE_ONLY_PATTERN.exec(next.masked);
        if (valueMatch?.groups?.figure !== undefined) {
            return { figure: valueMatch.groups.figure.trim(), nextIndex: index + 2 };
        }
    }
    return null;
}

/**
 * Reads one or more trailing self-correction clauses carrying a replacement level figure
 * (`, no, 40%`, `, actually 40%`, `, actually -9 dB`, `, make that 40%`) following a level clause,
 * optionally preceded by a comma-cut target figure (`, to 50%, actually 40%`).
 *
 * Returns `null` when no replacement level figure follows, so pure retractions (`actually no`,
 * `forget that`) and non-correction follow-ups (`to 50%, the chorus sounds muddy`) stay untouched.
 */
export function resolveTrailingLevelSelfCorrection(input: {
    actionName: string;
    clauses: readonly PromptClause[];
    clauseIndex: number;
    scopeMasked: string;
}): { consumedLastIndex: number; replacementMasked: string } | null {
    if (input.actionName !== 'setTrackGain' && input.actionName !== 'setMasterGain') {
        return null;
    }
    let cursor = input.clauseIndex + 1;
    const first = input.clauses[cursor];
    if (first !== undefined && CONNECTOR_VALUE_ONLY_PATTERN.test(first.masked)) {
        cursor += 1;
    }

    let lastFigure: string | null = null;
    while (cursor < input.clauses.length) {
        const step = readCorrectionStep(input.clauses, cursor);
        if (step === null) {
            break;
        }
        lastFigure = step.figure;
        cursor = step.nextIndex;
    }
    if (lastFigure === null) {
        return null;
    }

    const baseMasked = input.scopeMasked.replace(TRAILING_FIGURE_PATTERN, '').trimEnd();
    return {
        consumedLastIndex: cursor - 1,
        replacementMasked: `${baseMasked} to ${lastFigure}`,
    };
}
