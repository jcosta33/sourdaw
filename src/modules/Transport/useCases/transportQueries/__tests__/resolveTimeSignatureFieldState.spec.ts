import { describe, expect, it } from 'vitest';

import { resolveTimeSignatureFieldState } from '../resolveTimeSignatureFieldState';

import type { TimeSignatureChange } from '../../../models/TimeSignatureMap';

const NEBULA_DRIFT_CHANGES: readonly TimeSignatureChange[] = [
    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
];

describe('resolveTimeSignatureFieldState', () => {
    it('returns the project base meter when the time signature map is empty', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [],
                beat: 12,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 4,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null,
            editTarget: 'base',
            isMidBarEvent: false,
            differsFromBase: false,
            hasBeatZeroOverride: false,
        });
    });

    it.each([
        {
            label: 'just before the 6/8 event (beat 147.99)',
            beat: 147.99,
            expected: {
                numerator: 4,
                denominator: 4,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: null,
                editTarget: 'base' as const,
                isMidBarEvent: false,
                differsFromBase: false,
                hasBeatZeroOverride: false,
            },
        },
        {
            label: 'exactly at the 6/8 event (beat 148)',
            beat: 148,
            expected: {
                numerator: 6,
                denominator: 8,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: 148,
                editTarget: 'event' as const,
                isMidBarEvent: false,
                differsFromBase: true,
                hasBeatZeroOverride: false,
            },
        },
        {
            label: 'inside the 6/8 section (beat 153.5)',
            beat: 153.5,
            expected: {
                numerator: 6,
                denominator: 8,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: 148,
                editTarget: 'event' as const,
                isMidBarEvent: false,
                differsFromBase: true,
                hasBeatZeroOverride: false,
            },
        },
        {
            label: 'at the return to 4/4 (beat 160)',
            beat: 160,
            expected: {
                numerator: 4,
                denominator: 4,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: 160,
                editTarget: 'event' as const,
                isMidBarEvent: false,
                differsFromBase: false,
                hasBeatZeroOverride: false,
            },
        },
    ])('resolves Nebula Drift meter $label', ({ beat, expected }) => {
        expect(
            resolveTimeSignatureFieldState({
                changes: NEBULA_DRIFT_CHANGES,
                beat,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual(expected);
    });

    it('treats a beat-0 override as base-target while flagging differsFromBase and hasBeatZeroOverride', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }],
                beat: 8,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 3,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null,
            editTarget: 'base',
            isMidBarEvent: false,
            differsFromBase: true,
            hasBeatZeroOverride: true,
        });
    });

    it('flags only a beat-0 event whose meter differs from the project base', () => {
        const equal = resolveTimeSignatureFieldState({
            changes: [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }],
            beat: 8,
            defaultNumerator: 4,
            defaultDenominator: 4,
        });
        expect(equal.hasBeatZeroOverride).toBe(false);

        const differing = resolveTimeSignatureFieldState({
            changes: [{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }],
            beat: 8,
            defaultNumerator: 4,
            defaultDenominator: 4,
        });
        expect(differing.hasBeatZeroOverride).toBe(true);
    });

    it('targets a mid-project event even when its meter matches the project base', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [{ id: 'ts-160', beat: 160, numerator: 4, denominator: 4 }],
                beat: 164,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 4,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: 160,
            editTarget: 'event',
            isMidBarEvent: false,
            differsFromBase: false,
            hasBeatZeroOverride: false,
        });
    });

    it('flags a mid-bar meter event as read-only', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-5', beat: 5, numerator: 3, denominator: 4 },
                ],
                beat: 5,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 3,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: 5,
            editTarget: 'event',
            isMidBarEvent: true,
            differsFromBase: true,
            hasBeatZeroOverride: false,
        });
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'falls back to beat 0 for non-finite beat %s',
        (beat) => {
            expect(
                resolveTimeSignatureFieldState({
                    changes: NEBULA_DRIFT_CHANGES,
                    beat,
                    defaultNumerator: 4,
                    defaultDenominator: 4,
                })
            ).toEqual({
                numerator: 4,
                denominator: 4,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: null,
                editTarget: 'base',
                isMidBarEvent: false,
                differsFromBase: false,
                hasBeatZeroOverride: false,
            });
        }
    );

    it('falls back to beat 0 for negative infinity even when the beat-0 change differs from default', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 3, denominator: 4 },
                    { id: 'ts-16', beat: 16, numerator: 6, denominator: 8 },
                ],
                beat: Number.NEGATIVE_INFINITY,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 3,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null,
            editTarget: 'base',
            isMidBarEvent: false,
            differsFromBase: true,
            hasBeatZeroOverride: true,
        });
    });

    it('treats a sub-epsilon beat change as the base target', () => {
        expect(
            resolveTimeSignatureFieldState({
                changes: [{ id: 'ts-tiny', beat: 1e-7, numerator: 3, denominator: 4 }],
                beat: 4,
                defaultNumerator: 4,
                defaultDenominator: 4,
            })
        ).toEqual({
            numerator: 3,
            denominator: 4,
            baseNumerator: 4,
            baseDenominator: 4,
            changeBeat: null,
            editTarget: 'base',
            isMidBarEvent: false,
            differsFromBase: true,
            hasBeatZeroOverride: true,
        });
    });
});
