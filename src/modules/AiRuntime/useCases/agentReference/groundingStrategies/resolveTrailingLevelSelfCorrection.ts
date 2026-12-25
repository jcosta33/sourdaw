import { type PromptClauseSpan } from './splitAttachedSourceClauses';

const LEVEL_VALUE_SOURCE = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|percentage\s+points?|per[\s-]?cent|pct|d\s?b)`;
const COURTESY_TAIL_SOURCE = String.raw`(?:\s+(?:please|thanks|thank\s+you))?`;
const TRAILING_PUNCT_SOURCE = String.raw`[!?]*`;
const CONNECTOR_SOURCE = String.raw`(?:to|at|by|down|up)`;
const CHANGE_SUFFIX_SOURCE = String.raw`(?:quieter|louder|softer|lower|higher|hotter|less|more|down|up|cut|boost|off)`;

const CUE_UNIT_SOURCE = String.raw`(?:no\s+wait|make\s+that|i\s+mean|nope|no|wait|sorry|actually|rather)`;
const STACKED_CUES_SOURCE = String.raw`${CUE_UNIT_SOURCE}(?:\s+${CUE_UNIT_SOURCE}){0,2}`;

const CUE_ONLY_PATTERN = new RegExp(String.raw`^\s*${STACKED_CUES_SOURCE}\s*${TRAILING_PUNCT_SOURCE}\s*$`, 'iu');

const VALUE_TAIL_SOURCE = String.raw`(?:(?<connector>${CONNECTOR_SOURCE})\s+)?(?<figure>${LEVEL_VALUE_SOURCE})(?:\s+(?<changeSuffix>${CHANGE_SUFFIX_SOURCE}))?${COURTESY_TAIL_SOURCE}\s*${TRAILING_PUNCT_SOURCE}\s*$`;

const VALUE_ONLY_PATTERN = new RegExp(String.raw`^\s*${VALUE_TAIL_SOURCE}`, 'iu');
const CONNECTOR_VALUE_ONLY_PATTERN = new RegExp(
    String.raw`^\s*(?<connector>${CONNECTOR_SOURCE})\s+(?<figure>${LEVEL_VALUE_SOURCE})${COURTESY_TAIL_SOURCE}\s*${TRAILING_PUNCT_SOURCE}\s*$`,
    'iu'
);
const CUE_AND_VALUE_PATTERN = new RegExp(String.raw`^\s*${STACKED_CUES_SOURCE}\s+${VALUE_TAIL_SOURCE}`, 'iu');

const ORIGINAL_FIGURE_TAIL_PATTERN = new RegExp(
    String.raw`(?:(?<connector>\b${CONNECTOR_SOURCE})\s+)?(?<figure>${LEVEL_VALUE_SOURCE})\s*$`,
    'iu'
);
const ORIGINAL_AMBIGUOUS_TAIL_PATTERN =
    /(?<connector>\b(?:to|at))\s+(?:the\s+)?(?:max|maximum|full)(?:\s+(?:volume|level|gain))?\s*$/iu;

type CorrectionStep = {
    clause: PromptClauseSpan;
    explicitConnector: string;
    explicitConnectorOffset: number;
    figureOffset: number;
    figureLength: number;
    hasChangeSuffix: boolean;
    nextIndex: number;
};

function buildStepFromMatch(
    clause: PromptClauseSpan,
    match: RegExpExecArray,
    nextIndex: number
): CorrectionStep | null {
    const figure = match.groups?.figure;
    if (figure === undefined) {
        return null;
    }
    const figureIndex = match[0].indexOf(figure);
    const trimmedFigure = figure.trimEnd();
    const explicitConnector = (match.groups?.connector ?? '').toLowerCase();
    let explicitConnectorOffset = -1;
    if (explicitConnector.length > 0) {
        explicitConnectorOffset = match.index + match[0].toLowerCase().lastIndexOf(explicitConnector, figureIndex - 1);
    }
    return {
        clause,
        explicitConnector,
        explicitConnectorOffset,
        figureOffset: match.index + figureIndex,
        figureLength: trimmedFigure.length,
        hasChangeSuffix: match.groups?.changeSuffix !== undefined,
        nextIndex,
    };
}

function readCorrectionStep(clauses: readonly PromptClauseSpan[], index: number): CorrectionStep | null {
    let cursor = index;
    let sawCueOnly = false;
    while (cursor < clauses.length) {
        const current = clauses[cursor];
        if (current === undefined) {
            return null;
        }
        const inlineMatch = CUE_AND_VALUE_PATTERN.exec(current.masked);
        if (inlineMatch !== null) {
            return buildStepFromMatch(current, inlineMatch, cursor + 1);
        }
        if (sawCueOnly) {
            const valueMatch = VALUE_ONLY_PATTERN.exec(current.masked);
            if (valueMatch !== null) {
                return buildStepFromMatch(current, valueMatch, cursor + 1);
            }
        }
        if (!CUE_ONLY_PATTERN.test(current.masked)) {
            return null;
        }
        sawCueOnly = true;
        cursor += 1;
    }
    return null;
}

function readOriginalTail(
    scopeClause: PromptClauseSpan,
    clauses: readonly PromptClauseSpan[],
    clauseIndex: number
): { connector: string; startCursor: number; tailStart: number } {
    const figureMatch = ORIGINAL_FIGURE_TAIL_PATTERN.exec(scopeClause.masked);
    if (figureMatch !== null) {
        return {
            connector: (figureMatch.groups?.connector ?? '').toLowerCase(),
            startCursor: clauseIndex + 1,
            tailStart: figureMatch.index,
        };
    }
    const ambiguousMatch = ORIGINAL_AMBIGUOUS_TAIL_PATTERN.exec(scopeClause.masked);
    if (ambiguousMatch !== null) {
        return {
            connector: (ambiguousMatch.groups?.connector ?? '').toLowerCase(),
            startCursor: clauseIndex + 1,
            tailStart: ambiguousMatch.index,
        };
    }
    const nextClause = clauses[clauseIndex + 1];
    if (nextClause !== undefined) {
        const commaCutMatch = CONNECTOR_VALUE_ONLY_PATTERN.exec(nextClause.masked);
        if (commaCutMatch !== null) {
            return {
                connector: (commaCutMatch.groups?.connector ?? '').toLowerCase(),
                startCursor: clauseIndex + 2,
                tailStart: scopeClause.masked.length,
            };
        }
    }
    return { connector: '', startCursor: clauseIndex + 1, tailStart: scopeClause.masked.length };
}

function applyInPlaceReplacement(input: {
    fullMasked: string;
    tailStart: number;
    originalConnector: string;
    scopeStart: number;
    lastStep: CorrectionStep;
}): string {
    const { fullMasked, tailStart, originalConnector, scopeStart, lastStep } = input;
    const figureStart = lastStep.clause.start - scopeStart + lastStep.figureOffset;
    const figureEnd = figureStart + lastStep.figureLength;
    const chars = fullMasked.split('');

    if (lastStep.explicitConnector.length > 0) {
        const connStart = lastStep.clause.start - scopeStart + lastStep.explicitConnectorOffset;
        for (let i = tailStart; i < connStart; i += 1) {
            chars[i] = ' ';
        }
        return chars.join('');
    }
    if (lastStep.hasChangeSuffix) {
        for (let i = tailStart; i < figureStart; i += 1) {
            chars[i] = ' ';
        }
        return chars.join('');
    }
    const connector = originalConnector.length > 0 ? originalConnector : 'to';
    const placement = `${connector} `;
    if (figureStart - tailStart >= placement.length) {
        for (let i = tailStart; i < figureStart; i += 1) {
            chars[i] = ' ';
        }
        const writeStart = figureStart - placement.length;
        for (let i = 0; i < placement.length; i += 1) {
            chars[writeStart + i] = placement[i] ?? ' ';
        }
        return chars.join('');
    }
    const figure = fullMasked.slice(figureStart, figureEnd);
    return `${fullMasked.slice(0, tailStart).trimEnd()} ${connector} ${figure}`;
}

/**
 * Reads one or more trailing self-correction clauses carrying a replacement level figure
 * (`, no, 40%`, `, no actually 40%`, `, actually 40%!`, `, actually -9 dB`, `, actually by 10%`,
 * `, actually 40% quieter`) following a level or continuation clause, optionally preceded by a
 * comma-cut target figure (`, to 50%, actually 40%`).
 *
 * Preserves the original connector (`to`/`at`/`by`/`down`/`up`) when the correction states none,
 * strips ambiguous worded targets (`to max`, `at max`, `to maximum`, `to full`), and blanks
 * withdrawn text in place so character offsets and `continuationStarts` stay aligned.
 */
export function resolveTrailingLevelSelfCorrection(input: {
    actionName: string;
    clauses: readonly PromptClauseSpan[];
    clauseIndex: number;
    scopeClause: PromptClauseSpan;
    maskedPrompt: string;
}): { consumedLastIndex: number; end: number; masked: string } | null {
    if (input.actionName !== 'setTrackGain' && input.actionName !== 'setMasterGain') {
        return null;
    }
    const tail = readOriginalTail(input.scopeClause, input.clauses, input.clauseIndex);
    let cursor = tail.startCursor;
    let lastStep: CorrectionStep | null = null;
    while (cursor < input.clauses.length) {
        const step = readCorrectionStep(input.clauses, cursor);
        if (step === null) {
            break;
        }
        lastStep = step;
        cursor = step.nextIndex;
    }
    if (lastStep === null) {
        return null;
    }
    const consumedLastIndex = cursor - 1;
    const end = input.clauses[consumedLastIndex]?.end ?? input.scopeClause.end;
    const fullMasked = input.maskedPrompt.slice(input.scopeClause.start, end);
    const masked = applyInPlaceReplacement({
        fullMasked,
        tailStart: tail.tailStart,
        originalConnector: tail.connector,
        scopeStart: input.scopeClause.start,
        lastStep,
    });
    return { consumedLastIndex, end, masked };
}
