import { describe, expect, it } from 'vitest';

import { decideSetlistItemEnd, type SetlistItemEndInput } from '../decideSetlistItemEnd';

const BASE_INPUT: SetlistItemEndInput = {
    estimatedDuration: 180,
    autoStop: false,
    gapSeconds: 2,
    autoAdvance: true,
    isLast: false,
    endPassed: false,
    blockedByLoop: false,
};

describe('decideSetlistItemEnd', () => {
    it.each([0, -1])(
        'returns play-on when estimatedDuration is %d even when endPassed, blockedByLoop, autoStop, and isLast are true',
        (estimatedDuration) => {
            expect(
                decideSetlistItemEnd({
                    ...BASE_INPUT,
                    estimatedDuration,
                    endPassed: true,
                    blockedByLoop: true,
                    autoStop: true,
                    isLast: true,
                })
            ).toEqual({ kind: 'play-on' });
        }
    );

    it('returns past-end ahead of blockedByLoop, autoStop, autoAdvance, and isLast', () => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                endPassed: true,
                blockedByLoop: true,
                autoStop: true,
                autoAdvance: false,
                isLast: true,
            })
        ).toEqual({ kind: 'past-end' });

        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                endPassed: true,
                blockedByLoop: true,
                autoStop: true,
                autoAdvance: true,
                isLast: true,
            })
        ).toEqual({ kind: 'past-end' });
    });

    it('returns loops ahead of autoStop, autoAdvance, and isLast', () => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                blockedByLoop: true,
                autoStop: true,
                autoAdvance: false,
                isLast: true,
            })
        ).toEqual({ kind: 'loops' });

        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                blockedByLoop: true,
                autoStop: true,
                autoAdvance: true,
                isLast: true,
            })
        ).toEqual({ kind: 'loops' });
    });

    it.each([true, false])('returns stop when autoStop is true and autoAdvance is %s', (autoAdvance) => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                autoStop: true,
                autoAdvance,
            })
        ).toEqual({ kind: 'stop' });
    });

    it.each([false, true])('returns play-on when autoAdvance is false (isLast: %s)', (isLast) => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                autoAdvance: false,
                isLast,
            })
        ).toEqual({ kind: 'play-on' });
    });

    it('returns stop when autoAdvance is true and isLast is true', () => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                autoAdvance: true,
                isLast: true,
            })
        ).toEqual({ kind: 'stop' });
    });

    it('returns advance with gapSeconds when autoAdvance is true and the item is not last', () => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                autoAdvance: true,
                isLast: false,
                gapSeconds: 2,
            })
        ).toEqual({ kind: 'advance', gapSeconds: 2 });
    });

    it.each([0, -3])('clamps gapSeconds %d to 0 when advancing', (gapSeconds) => {
        expect(
            decideSetlistItemEnd({
                ...BASE_INPUT,
                autoAdvance: true,
                isLast: false,
                gapSeconds,
            })
        ).toEqual({ kind: 'advance', gapSeconds: 0 });
    });
});
