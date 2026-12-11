import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { getValueMismatchReason } from './getValueMismatchReason';
import { normalizePromptText } from './normalizePromptText';
import { type ActionPromptScope } from './promptScope';

type TimeSignatureValueRule = Extract<
    NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['valueRules'][number],
    { kind: 'time-signature' }
>;

function getConnectorBoundTimeSignatures(
    maskedScope: string,
    matches: readonly RegExpExecArray[],
    connectorName: 'from' | 'to'
): RegExpExecArray[] {
    const boundMatches: RegExpExecArray[] = [];
    const connectorPattern = new RegExp(`\\b${connectorName}\\b`, 'giu');
    for (const connector of maskedScope.matchAll(connectorPattern)) {
        const connectorEnd = connector.index + connector[0].length;
        const candidate = matches.find((item) => {
            if (item.index < connectorEnd) {
                return false;
            }
            return /^[\s:=]*$/u.test(maskedScope.slice(connectorEnd, item.index));
        });
        if (candidate && !boundMatches.includes(candidate)) {
            boundMatches.push(candidate);
        }
    }
    return boundMatches;
}

function isExplicitTimeSignatureDestination(actionScope: ActionPromptScope, match: RegExpExecArray): boolean {
    const fromConnector = /\bfrom\b/iu.exec(actionScope.masked);
    if (fromConnector && fromConnector.index < match.index) {
        return false;
    }
    const normalizedPrefix = normalizePromptText(actionScope.masked.slice(0, match.index));
    const normalizedIntent = normalizePromptText(actionScope.matchedIntentPhrase);
    const intentIndex = normalizedPrefix.lastIndexOf(normalizedIntent);
    if (intentIndex < 0) {
        return false;
    }
    const intentSuffix = normalizedPrefix.slice(intentIndex + normalizedIntent.length).trim();
    return (
        intentSuffix.length === 0 ||
        intentSuffix === 'to' ||
        intentSuffix === 'as' ||
        intentSuffix === 'at' ||
        intentSuffix.endsWith(' to') ||
        intentSuffix.endsWith(' as')
    );
}

function findDestinationFromCurrentMeter(
    maskedScope: string,
    matches: readonly RegExpExecArray[],
    context: ProjectContext
): RegExpExecArray | null {
    const sourceMatches = getConnectorBoundTimeSignatures(maskedScope, matches, 'from');
    const destinationMatches = getConnectorBoundTimeSignatures(maskedScope, matches, 'to');
    if (sourceMatches.length !== 1 || destinationMatches.length !== 1) {
        return null;
    }
    const source = sourceMatches[0];
    const destination = destinationMatches[0];
    if (!source || !destination || source !== matches[0] || destination !== matches[1]) {
        return null;
    }
    const sourceNumerator = Number.parseInt(source[1] ?? '', 10);
    const sourceDenominator = Number.parseInt(source[2] ?? '', 10);
    if (sourceNumerator !== context.timeSignature[0] || sourceDenominator !== context.timeSignature[1]) {
        return null;
    }
    return destination;
}

function findStatedTimeSignature(actionScope: ActionPromptScope, context: ProjectContext): RegExpExecArray | null {
    const matches = [...actionScope.masked.matchAll(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/gu)];
    if (matches.length === 2) {
        return findDestinationFromCurrentMeter(actionScope.masked, matches, context);
    }
    const onlyMatch = matches.length === 1 ? matches[0] : undefined;
    if (!onlyMatch || !isExplicitTimeSignatureDestination(actionScope, onlyMatch)) {
        return null;
    }
    return onlyMatch;
}

type TimeSignatureValueInput = {
    valueRule: TimeSignatureValueRule;
    assertedValue: unknown;
    actionScope: ActionPromptScope;
    groundedArguments: Record<string, unknown>;
    context: ProjectContext;
};

export function validateTimeSignatureValue({
    valueRule,
    assertedValue,
    actionScope,
    groundedArguments,
    context,
}: TimeSignatureValueInput): string | null {
    if (/\b(?:either|or)\b/iu.test(actionScope.masked)) {
        return `Provider value ${valueRule.argument} is not grounded in the user request`;
    }
    const match = findStatedTimeSignature(actionScope, context);
    if (!match) {
        return `Provider value ${valueRule.argument} is not grounded in the user request`;
    }
    const numerator = Number.parseInt(match[1] ?? '', 10);
    const denominator = Number.parseInt(match[2] ?? '', 10);
    if (assertedValue !== numerator || groundedArguments[valueRule.denominatorArgument] !== denominator) {
        return getValueMismatchReason(valueRule.argument);
    }
    return null;
}
