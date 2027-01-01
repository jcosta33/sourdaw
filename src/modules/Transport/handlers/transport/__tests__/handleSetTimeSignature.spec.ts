import { beforeEach, describe, expect, it, vi } from 'vitest';

import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { handleSetTimeSignature } from '../handleSetTimeSignature';

const transport = vi.hoisted(() => ({
    present: true,
    numerator: 4,
    denominator: 4,
}));

const setTimeSignatureMock = vi.hoisted(() =>
    vi.fn((numerator: number, denominator: number) => {
        transport.numerator = numerator;
        transport.denominator = denominator;
    })
);

vi.mock('../../../useCases/setTimeSignature', () => ({
    setTimeSignature: setTimeSignatureMock,
}));

vi.mock('../../../useCases/transportQueries/getTransportState', () => ({
    getTransportState: vi.fn(() => {
        if (!transport.present) {
            return null;
        }
        return {
            timeSignatureNumerator: transport.numerator,
            timeSignatureDenominator: transport.denominator,
        };
    }),
}));

describe('handleSetTimeSignature', () => {
    beforeEach(() => {
        transport.present = true;
        transport.numerator = 4;
        transport.denominator = 4;
        setTimeSignatureMock.mockClear();
        timeSignatureMapStore.set({ changes: [] });
    });

    it('captures an inverse action that restores the previous time signature', () => {
        const action = { type: 'setTimeSignature' as const, payload: { numerator: 7, denominator: 8 } };
        const description = handleSetTimeSignature.describe(action);
        const inverseAction = description.inverseAction;

        expect(inverseAction).toEqual({
            type: 'setTimeSignature',
            payload: {
                denominator: 4,
                expectedDenominator: 8,
                expectedNumerator: 7,
                numerator: 4,
            },
        });
        expect(description.redoAction).toEqual({
            type: 'setTimeSignature',
            payload: {
                denominator: 8,
                expectedDenominator: 4,
                expectedNumerator: 4,
                numerator: 7,
            },
        });

        void handleSetTimeSignature.execute(action);
        expect([transport.numerator, transport.denominator]).toEqual([7, 8]);
        if (inverseAction?.type !== 'setTimeSignature') {
            throw new Error('Expected setTimeSignature to produce a matching inverse action');
        }
        void handleSetTimeSignature.execute(inverseAction);

        expect([transport.numerator, transport.denominator]).toEqual([4, 4]);
    });

    it('rejects a guarded inverse after a collaborator changes the time signature', () => {
        const action = { type: 'setTimeSignature' as const, payload: { numerator: 7, denominator: 8 } };
        const inverseAction = handleSetTimeSignature.describe(action).inverseAction;
        if (inverseAction?.type !== 'setTimeSignature') {
            throw new Error('Expected setTimeSignature to produce a matching inverse action');
        }
        void handleSetTimeSignature.execute(action);
        transport.numerator = 5;
        transport.denominator = 4;

        expect(handleSetTimeSignature.validate?.(inverseAction, { actionIndex: 0, actions: [inverseAction] })).toBe(
            false
        );
        expect(handleSetTimeSignature.execute(inverseAction)).toEqual({ status: 'conflict' });
        expect([transport.numerator, transport.denominator]).toEqual([5, 4]);
    });

    it('does not consume a guarded inverse when a collaborator already chose its replacement value', () => {
        const inverse = {
            type: 'setTimeSignature' as const,
            payload: {
                denominator: 4,
                expectedDenominator: 8,
                expectedNumerator: 7,
                numerator: 4,
            },
        };

        expect(handleSetTimeSignature.isNoop?.(inverse)).toBe(false);
    });

    it('declares conflict reporting and checks single-field expectedNumerator/expectedDenominator guards', () => {
        expect(handleSetTimeSignature.canReportConflict).toBe(true);

        const numeratorOnly = {
            type: 'setTimeSignature' as const,
            payload: { numerator: 4, denominator: 4, expectedNumerator: 7 },
        };
        expect(handleSetTimeSignature.validate?.(numeratorOnly, { actions: [numeratorOnly], actionIndex: 0 })).toBe(
            false
        );
        expect(handleSetTimeSignature.isNoop?.(numeratorOnly)).toBe(false);
        expect(handleSetTimeSignature.execute(numeratorOnly)).toEqual({ status: 'conflict' });
        expect(handleSetTimeSignature.canReapplyAfterDivergence?.(numeratorOnly)).toBe(false);

        const denominatorOnly = {
            type: 'setTimeSignature' as const,
            payload: { numerator: 4, denominator: 4, expectedDenominator: 8 },
        };
        expect(handleSetTimeSignature.validate?.(denominatorOnly, { actions: [denominatorOnly], actionIndex: 0 })).toBe(
            false
        );
        expect(handleSetTimeSignature.isNoop?.(denominatorOnly)).toBe(false);
        expect(handleSetTimeSignature.execute(denominatorOnly)).toEqual({ status: 'conflict' });
        expect(handleSetTimeSignature.canReapplyAfterDivergence?.(denominatorOnly)).toBe(false);
    });

    it('handles null transport state without writing when unguarded and conflicts when guarded', () => {
        transport.present = false;
        const unguarded = { type: 'setTimeSignature' as const, payload: { numerator: 3, denominator: 4 } };
        expect(handleSetTimeSignature.validate?.(unguarded, { actions: [unguarded], actionIndex: 0 })).toBe(true);
        expect(handleSetTimeSignature.execute(unguarded)).toEqual({ status: 'no-write' });
        expect(handleSetTimeSignature.describe(unguarded)).toEqual({
            label: 'Set time signature 3/4',
            inverseAction: null,
        });

        const guarded = {
            type: 'setTimeSignature' as const,
            payload: { numerator: 3, denominator: 4, expectedNumerator: 4, expectedDenominator: 4 },
        };
        expect(handleSetTimeSignature.validate?.(guarded, { actions: [guarded], actionIndex: 0 })).toBe(false);
        expect(handleSetTimeSignature.execute(guarded)).toEqual({ status: 'conflict' });
        expect(setTimeSignatureMock).not.toHaveBeenCalled();
    });

    it.each([
        { numerator: 99, denominator: 4 },
        { numerator: 4, denominator: 3 },
    ])(
        'rejects invalid meter $numerator/$denominator in validate, execute, and describe',
        ({ numerator, denominator }) => {
            const action = { type: 'setTimeSignature' as const, payload: { numerator, denominator } };
            expect(handleSetTimeSignature.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
            expect(handleSetTimeSignature.execute(action)).toEqual({ status: 'conflict' });
            expect(handleSetTimeSignature.describe(action)).toEqual({
                label: `Set time signature ${numerator}/${denominator}`,
                inverseAction: null,
            });
            expect(setTimeSignatureMock).not.toHaveBeenCalled();
        }
    );

    it('recognizes a request that already matches the current time signature', () => {
        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 4, denominator: 4 },
            })
        ).toBe(true);
        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 7, denominator: 8 },
            })
        ).toBe(false);
    });

    it('reads the effective starting meter for guards and the described inverse', () => {
        transport.numerator = 3;
        transport.denominator = 4;
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }],
        });

        const action = {
            type: 'setTimeSignature' as const,
            payload: { numerator: 2, denominator: 4, expectedNumerator: 4, expectedDenominator: 4 },
        };
        expect(handleSetTimeSignature.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);

        const baseGuarded = {
            type: 'setTimeSignature' as const,
            payload: { numerator: 2, denominator: 4, expectedNumerator: 3, expectedDenominator: 4 },
        };
        expect(handleSetTimeSignature.validate?.(baseGuarded, { actions: [baseGuarded], actionIndex: 0 })).toBe(false);
        expect(handleSetTimeSignature.execute(baseGuarded)).toEqual({ status: 'conflict' });

        const description = handleSetTimeSignature.describe(action);
        expect(description.inverseAction).toEqual({
            type: 'setTimeSignature',
            payload: { numerator: 4, denominator: 4, expectedNumerator: 2, expectedDenominator: 4 },
        });
        expect(description.redoAction).toEqual({
            type: 'setTimeSignature',
            payload: { numerator: 2, denominator: 4, expectedNumerator: 4, expectedDenominator: 4 },
        });
    });

    it('treats a request as a noop when the effective starting meter matches', () => {
        transport.numerator = 3;
        transport.denominator = 4;
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }],
        });

        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 4 },
            })
        ).toBe(false);
        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 4, denominator: 4 },
            })
        ).toBe(true);

        transport.numerator = 4;
        transport.denominator = 4;
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }],
        });
        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 3, denominator: 4 },
            })
        ).toBe(true);
        expect(
            handleSetTimeSignature.isNoop?.({
                type: 'setTimeSignature',
                payload: { numerator: 6, denominator: 8 },
            })
        ).toBe(false);
    });
});
