import { getBarAtBeat, getBarStartBeat } from '#/modules/Transport/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { type PromptNumber } from './classifyPromptDecibelFigures';
import { parsePromptNumberValue } from './parsePromptNumberValue';
import { readBarPositionBeat } from './readBarPositionBeat';
import { readChordMeter } from './readChordMeter';

const POSITION_EPSILON = 1e-9;

const BAR_SINGULAR_PREFIX_PATTERN = /(?:^|[^\p{L}\p{N}_])(?:bar|measure)\s*$/iu;
const BAR_PLURAL_PREFIX_PATTERN = /(?:^|[^\p{L}\p{N}_])(?:bars|measures)\s*$/iu;
const POSITION_PREFIX_PATTERN = /(?:^|[^\p{L}\p{N}_])(?:bars?|measures?|beats?)\s*$/iu;
const BAR_SUFFIX_PATTERN = /^\s*(?:bars?|measures?)\b/iu;
const ANY_UNIT_SUFFIX_PATTERN =
    /^\s*(?:beats?|bars?|measures?|seconds?|secs?|ms|milliseconds?|minutes?|mins?|d\s?b|decibels?|k?hz|hertz)\b/iu;
const NON_BEAT_UNIT_SUFFIX_PATTERN =
    /^\s*(?:seconds?|secs?|ms|milliseconds?|minutes?|mins?|d\s?b|decibels?|k?hz|hertz)\b/iu;
const POSITION_DISALLOWED_SUFFIX_PATTERN =
    /^\s*(?:bars?|measures?|seconds?|secs?|ms|milliseconds?|minutes?|mins?|d\s?b|decibels?|k?hz|hertz)\b/iu;
const BACKWARD_DIRECTION_PATTERN = /\b(?:back|backward|backwards|left|earlier)\b/iu;
const FORWARD_DIRECTION_PATTERN = /\b(?:forward|forwards|right|later)\b/iu;

type ReadBeatOrBarExpectedNumbersInput = {
    unit: 'beat-or-bar-position' | 'beat-or-bar-delta';
    maskedScope: string;
    numbers: readonly PromptNumber[];
    groundedArguments: Readonly<Record<string, unknown>>;
    context: ProjectContext;
};

/**
 * Resolves a single beat-or-bar position or delta figure in a prompt scope to its expected beat value.
 * Bar positions and integer bar deltas consult the project's time-signature map; mismatches fail closed.
 */
export function readBeatOrBarExpectedNumbers({
    unit,
    maskedScope,
    numbers,
    groundedArguments,
    context,
}: ReadBeatOrBarExpectedNumbersInput): number[] | null {
    if (numbers.length === 0) {
        return [];
    }
    if (numbers.length !== 1) {
        return null;
    }

    const number = numbers[0];
    if (number === undefined || number.raw.endsWith('%')) {
        return null;
    }
    const rawValue = parsePromptNumberValue(number.raw);
    if (rawValue === null || !Number.isFinite(rawValue)) {
        return null;
    }

    const prefix = maskedScope.slice(0, number.index);
    const suffix = maskedScope.slice(number.end);

    if (unit === 'beat-or-bar-position') {
        if (BAR_SINGULAR_PREFIX_PATTERN.test(prefix)) {
            if (ANY_UNIT_SUFFIX_PATTERN.test(suffix)) {
                return null;
            }
            if (/^[+-]/u.test(number.raw) || !Number.isInteger(rawValue) || rawValue < 1) {
                return null;
            }
            const beat = readBarPositionBeat(rawValue, context);
            return beat === null ? null : [beat];
        }
        if (BAR_PLURAL_PREFIX_PATTERN.test(prefix) || POSITION_DISALLOWED_SUFFIX_PATTERN.test(suffix)) {
            return null;
        }
        return [rawValue];
    }

    if (POSITION_PREFIX_PATTERN.test(prefix)) {
        return null;
    }

    const hasExplicitSign = /^[+-]/u.test(number.raw);
    const hasBackward = BACKWARD_DIRECTION_PATTERN.test(maskedScope);
    const hasForward = FORWARD_DIRECTION_PATTERN.test(maskedScope);
    if (hasBackward && hasForward) {
        return null;
    }
    if (hasExplicitSign && ((hasBackward && rawValue > 0) || (hasForward && rawValue < 0))) {
        return null;
    }
    const signedValue = !hasExplicitSign && hasBackward ? -Math.abs(rawValue) : rawValue;

    if (BAR_SUFFIX_PATTERN.test(suffix)) {
        const meter = readChordMeter(context);
        if (meter === null) {
            return null;
        }

        const clipId = groundedArguments.clipId;
        const clip =
            typeof clipId === 'string'
                ? context.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId)
                : undefined;

        if (Number.isInteger(signedValue)) {
            if (signedValue === 0) {
                return [0];
            }
            if (clip !== undefined) {
                const { bar } = getBarAtBeat(clip.startBeat);
                const currentBarStart = getBarStartBeat(bar);
                const targetBarStart = getBarStartBeat(bar + signedValue);
                if (currentBarStart === null || targetBarStart === null) {
                    return null;
                }
                const activeSegmentStart =
                    meter.changes
                        .filter((change) => change.beat <= clip.startBeat + POSITION_EPSILON)
                        .toSorted((left, right) => left.beat - right.beat)
                        .at(-1)?.beat ?? 0;
                if (activeSegmentStart > currentBarStart + POSITION_EPSILON) {
                    if (signedValue < 0) {
                        return null;
                    }
                    return [targetBarStart - activeSegmentStart];
                }
                return [targetBarStart - currentBarStart];
            }
            if (meter.changes.length > 0) {
                return null;
            }
            return [signedValue * meter.numerator * (4 / meter.denominator)];
        }

        if (clip === undefined && meter.changes.length > 0) {
            return null;
        }
        const anchorBeat = clip?.startBeat ?? 0;
        const inForce = meter.changes
            .filter((change) =>
                signedValue < 0
                    ? change.beat < anchorBeat - POSITION_EPSILON
                    : change.beat <= anchorBeat + POSITION_EPSILON
            )
            .toSorted((left, right) => left.beat - right.beat)
            .at(-1) ?? { numerator: meter.numerator, denominator: meter.denominator };
        const deltaBeats = signedValue * inForce.numerator * (4 / inForce.denominator);
        if (anchorBeat + deltaBeats < -POSITION_EPSILON) {
            return null;
        }
        const spanStart = Math.min(anchorBeat, anchorBeat + deltaBeats);
        const spanEnd = Math.max(anchorBeat, anchorBeat + deltaBeats);
        const crossesChange = meter.changes.some(
            (change) => change.beat > spanStart + POSITION_EPSILON && change.beat < spanEnd - POSITION_EPSILON
        );
        if (crossesChange) {
            return null;
        }
        return [deltaBeats];
    }

    if (NON_BEAT_UNIT_SUFFIX_PATTERN.test(suffix)) {
        return null;
    }
    return [signedValue];
}
