import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getProjectHandlers } from '#/modules/Project/useCases';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

function makeTuning(name: string, base = 440) {
    return {
        name,
        frequencies: Array.from({ length: 128 }, (_, index) => base * 2 ** ((index - 69) / 12)),
    };
}

function makeEntry() {
    const prior = makeTuning('Equal Temperament', 440);
    const next = makeTuning('Just', 432);
    return {
        id: 'e1',
        label: 'Import Scala tuning: Just',
        timestamp: 1,
        action: { type: 'setProjectTuning' as const, payload: { tuning: next } },
        inverseAction: { type: 'setProjectTuning' as const, payload: { tuning: prior } },
        redoAction: { type: 'setProjectTuning' as const, payload: { tuning: next } },
    };
}

describe('setProjectTuning session replay contract', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getProjectHandlers());
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('is registered as a version-1 forward reversible contract', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setProjectTuning'
        );
        expect(contract).toMatchObject({ role: 'forward', operationVersion: 1 });
    });

    it('validates argument shape and rejects extra keys or wrong primitive types', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setProjectTuning'
        );
        const valid = makeTuning('Just', 432);

        expect(contract?.validateArguments({ tuning: valid })).toBe(true);
        expect(contract?.validateArguments({ tuning: valid, expectedTuning: makeTuning('Prior', 440) })).toBe(true);
        expect(contract?.validateArguments({ tuning: { ...valid, extra: true } })).toBe(false);
        expect(contract?.validateArguments({ tuning: valid, expectedTuning: { ...valid, extra: true } })).toBe(false);
        expect(contract?.validateArguments({ tuning: { name: 'Bad', frequencies: ['440'] } })).toBe(false);
        expect(contract?.validateArguments({})).toBe(false);
    });

    it('validates guarded reversible entries and rejects tampered expectedTuning legs', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setProjectTuning'
        );
        const validateEntryRaw = contract?.validateEntry as (entry: unknown) => boolean;
        const legacy = makeEntry();
        const prior = legacy.inverseAction.payload.tuning;
        const next = legacy.action.payload.tuning;
        const tampered = makeTuning('Tampered', 415);
        const guarded = {
            ...legacy,
            inverseAction: { type: 'setProjectTuning' as const, payload: { tuning: prior, expectedTuning: next } },
            redoAction: { type: 'setProjectTuning' as const, payload: { tuning: next, expectedTuning: prior } },
        };

        expect(validateEntryRaw(guarded)).toBe(true);
        expect(
            validateEntryRaw({
                ...guarded,
                inverseAction: {
                    type: 'setProjectTuning',
                    payload: { tuning: prior, expectedTuning: tampered },
                },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...guarded,
                redoAction: {
                    type: 'setProjectTuning',
                    payload: { tuning: next, expectedTuning: tampered },
                },
            })
        ).toBe(false);
        expect(validateEntryRaw({ ...guarded, redoAction: legacy.redoAction })).toBe(false);
        expect(
            validateEntryRaw({
                ...legacy,
                redoAction: { type: 'setProjectTuning', payload: { tuning: tampered } },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...legacy,
                action: { type: 'setProjectTuning', payload: { tuning: next, expectedTuning: prior } },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...guarded,
                action: { type: 'setProjectTuning', payload: { tuning: next, expectedTuning: tampered } },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...legacy,
                action: { type: 'setProjectTuning', payload: { tuning: next, expectedTuning: undefined } },
            })
        ).toBe(false);
    });

    it('validates reversible entries and rejects missing legs, extra keys, wrong length, or non-positive frequencies', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === 'setProjectTuning'
        );
        const validateEntryRaw = contract?.validateEntry as (entry: unknown) => boolean;
        const valid = makeEntry();
        const nonPositive = {
            name: 'Bad',
            frequencies: valid.action.payload.tuning.frequencies.with(0, 0),
        };

        expect(validateEntryRaw(valid)).toBe(true);
        expect(validateEntryRaw({ ...valid, redoAction: undefined })).toBe(false);
        expect(validateEntryRaw({ ...valid, inverseAction: undefined })).toBe(false);
        expect(
            validateEntryRaw({
                ...valid,
                action: {
                    type: 'setProjectTuning',
                    payload: { tuning: { ...valid.action.payload.tuning, extra: true } },
                },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...valid,
                action: {
                    type: 'setProjectTuning',
                    payload: { tuning: { name: 'Short', frequencies: [440] } },
                },
            })
        ).toBe(false);
        expect(
            validateEntryRaw({
                ...valid,
                action: {
                    type: 'setProjectTuning',
                    payload: { tuning: nonPositive },
                },
            })
        ).toBe(false);
    });
});
