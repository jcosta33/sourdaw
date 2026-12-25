import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { blankRanges } from '../blankRanges';

import { escapeRegExp } from './escapeRegExp';
import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { hasMaskedQuotation } from './hasMaskedQuotation';
import { hasOnlyOwnedWords } from './hasOnlyOwnedWords';
import { hasUnreadMark } from './hasUnreadMark';
import { isNegatedUnplannedCommand } from './isNegatedUnplannedCommand';
import { isReferencedPercentLevelClause } from './isReferencedPercentLevelClause';
import { type PlannedCommandOpening, readPlannedCommandOpening } from './readPlannedCommandOpening';
import { withoutFigureMarks } from './withoutFigureMarks';

/** Minimal shape of a planned tool call needed to verify consumed quoted arguments. */
export type PlannedCallSummary = {
    name: string;
    arguments: Readonly<Record<string, unknown>>;
};

/**
 * Blanks quoted `text-after-connector` argument values in `segment` when the raw quote stands directly
 * after the rule's connector and its unquoted text equals a planned call's argument for the same action.
 */
function blankConsumedQuotedConnectorArgument(
    segment: string,
    rawSegment: string | undefined,
    opening: PlannedCommandOpening,
    plannedCalls: readonly PlannedCallSummary[] | undefined
): string {
    if (rawSegment === undefined || rawSegment.length !== segment.length || plannedCalls === undefined) {
        return segment;
    }
    const rules = getExecutableAppActionGroundingRules(opening.actionType)?.valueRules ?? [];
    const connectorRules = rules.filter(
        (rule): rule is Extract<typeof rule, { kind: 'text-after-connector' }> => rule.kind === 'text-after-connector'
    );
    if (connectorRules.length === 0) {
        return segment;
    }
    const rawQuotes = findQuotedLabelSpans(rawSegment);
    if (rawQuotes.length === 0) {
        return segment;
    }
    const leadingTrim = segment.length - opening.text.length;
    const searchStart = leadingTrim + opening.index;
    const consumedCallIndices = new Set<number>();
    const spansToBlank: { start: number; end: number }[] = [];
    for (const rule of connectorRules) {
        const connectorPattern = new RegExp(`\\b${escapeRegExp(rule.connector)}\\s+`, 'giu');
        connectorPattern.lastIndex = searchStart;
        for (const match of rawSegment.matchAll(connectorPattern)) {
            if (rawQuotes.some((quote) => match.index >= quote.start && match.index < quote.end)) {
                continue;
            }
            const quoteStart = match.index + match[0].length;
            const quote = rawQuotes.find((candidate) => candidate.start === quoteStart);
            if (quote === undefined) {
                continue;
            }
            const innerText = rawSegment.slice(quote.start + 1, quote.end - 1);
            const matchingCallIndex = plannedCalls.findIndex(
                (call, callIndex) =>
                    !consumedCallIndices.has(callIndex) &&
                    call.name === opening.actionType &&
                    call.arguments[rule.argument] === innerText
            );
            if (matchingCallIndex >= 0) {
                consumedCallIndices.add(matchingCallIndex);
                spansToBlank.push(quote);
            }
        }
    }
    return spansToBlank.length === 0 ? segment : blankRanges(segment, spansToBlank, ' ');
}

/**
 * Whether another command owns the whole segment: it resolves to a command other than a chord add, the
 * batch holds a call of that command, the segment holds no masked quotation (quote marks around blanks, which
 * is free text the masking hid), and every word after the opening words belongs to the closed argument
 * vocabulary. Any other word may carry a chord, so it leaves the segment unowned. A quotation that holds only
 * project names stays unblanked and is admitted, since each name sits in a name slot (`mute "Drums"`). A
 * quoted `text-after-connector` argument is blanked before these checks when it exactly equals the planned
 * call's argument value for that action. Beside a chord, another command's segment also holds no naming
 * phrase ("named", "called", "titled" are not in the vocabulary): named words are free text that may carry a
 * chord request, and refusing a command that names what it creates is a kept over-refusal. A percent sign is
 * the unit of a figure ("50%") and a slash directly between two digits joins the figures of a time signature
 * ("3/4"); the token reader judges each figure, so both are taken out before the mark check here and nowhere
 * else.
 */
export function isOwnedByOtherCommand(
    segment: string,
    plannedActionNames: readonly string[],
    rawSegment?: string,
    plannedCalls?: readonly PlannedCallSummary[]
): boolean {
    if (plannedActionNames.includes('setTrackGain') && isReferencedPercentLevelClause(segment)) {
        return true;
    }
    if (isNegatedUnplannedCommand(segment, plannedActionNames)) {
        return true;
    }
    const opening = readPlannedCommandOpening(segment, plannedActionNames);
    if (opening === null) {
        return false;
    }
    const cleanedSegment = blankConsumedQuotedConnectorArgument(segment, rawSegment, opening, plannedCalls);
    const leadingTrim = segment.length - opening.text.length;
    const cleanedOpening: PlannedCommandOpening =
        cleanedSegment === segment ? opening : { ...opening, text: cleanedSegment.slice(leadingTrim) };
    return (
        !hasMaskedQuotation(cleanedSegment) &&
        !hasUnreadMark(withoutFigureMarks(cleanedSegment)) &&
        hasOnlyOwnedWords(cleanedOpening)
    );
}
