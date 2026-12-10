import { type ProjectContext } from '../../../models/ProjectContext';

import { getValueMismatchReason } from './getValueMismatchReason';
import { isStatedLength } from './isStatedLength';
import { type ActionClause } from './promptScope';
import { type StatedQuantity } from './readStatedQuantities';

type ChordLengthRule = {
    argument: string;
    mayOmitWhenUnmentioned?: boolean;
    defaultWhenUnmentioned?: number;
};

type ChordLengthInput = {
    valueRule: ChordLengthRule;
    assertedValue: unknown;
    clause: ActionClause | undefined;
    context: ProjectContext;
};

type BeatsReading = { beats: number } | { refusal: string };

function describeQuantity(clause: ActionClause, quantity: StatedQuantity): string {
    return clause.text.slice(quantity.span.start, quantity.span.end);
}

/** The musical-time beat law: a bar is `numerator * (4 / denominator)` quarter-note beats. */
function getBeatsPerBar([numerator, denominator]: ProjectContext['timeSignature']): number {
    return numerator * (4 / denominator);
}

/**
 * Bars become beats only where the context proves one meter holds over the whole chord: a project with
 * no meter changes at all. Any change, or a context that does not list them, would need a guess.
 */
function readBarsAsBeats(bars: number, stated: string, argument: string, context: ProjectContext): BeatsReading {
    if (context.timeSignatureChanges === undefined) {
        return {
            refusal: `Provider value ${argument} cannot be read from ${stated}: the project context does not list its meter changes`,
        };
    }
    if (context.timeSignatureChanges.length > 0) {
        return {
            refusal: `Provider value ${argument} cannot be read from ${stated}: the project's meter changes, so the bars' length in beats is not proven`,
        };
    }
    return { beats: bars * getBeatsPerBar(context.timeSignature) };
}

function readLengthAsBeats(
    length: StatedQuantity,
    stated: string,
    argument: string,
    context: ProjectContext
): BeatsReading {
    if (!length.boundAsLength || length.value === null) {
        return { refusal: getValueMismatchReason(argument) };
    }
    if (length.unit === 'bar') {
        return readBarsAsBeats(length.value, stated, argument, context);
    }
    return { beats: length.value };
}

function validateUnstatedLength(valueRule: ChordLengthRule, assertedValue: unknown): string | null {
    if (assertedValue === undefined && valueRule.mayOmitWhenUnmentioned === true) {
        return null;
    }
    if (assertedValue !== undefined && assertedValue === valueRule.defaultWhenUnmentioned) {
        return null;
    }
    return getValueMismatchReason(valueRule.argument);
}

/**
 * A chord's length is the user's only when its own clause states exactly one length, in beats or in bars,
 * worded as a length, and the call supplies it in beats. A stated length is never left to the default.
 */
export function validateChordLengthValue({
    valueRule,
    assertedValue,
    clause,
    context,
}: ChordLengthInput): string | null {
    if (clause === undefined) {
        return getValueMismatchReason(valueRule.argument);
    }
    const lengths = clause.quantities.filter(isStatedLength);
    const [length] = lengths;
    if (length === undefined) {
        return validateUnstatedLength(valueRule, assertedValue);
    }
    if (lengths.length > 1) {
        return getValueMismatchReason(valueRule.argument);
    }
    const stated = describeQuantity(clause, length);
    if (assertedValue === undefined) {
        return `Provider value ${valueRule.argument} was omitted, but the request states a length of ${stated}`;
    }
    const reading = readLengthAsBeats(length, stated, valueRule.argument, context);
    if ('refusal' in reading) {
        return reading.refusal;
    }
    return assertedValue === reading.beats ? null : getValueMismatchReason(valueRule.argument);
}
