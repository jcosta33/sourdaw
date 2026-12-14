import { describe, expect, it } from 'vitest';

import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';
import { validateTransportToggleSessionEntry } from '../validateTransportToggleSessionEntry';

const ACTION_TYPES = ['toggleCountIn', 'togglePreRoll'] as const;

type Leg = { enabled: unknown; expectedEnabled?: unknown };

function entryOf(actionType: string, legs: { action: Leg; inverse: Leg; redo: Leg }) {
    return {
        action: { type: actionType, payload: legs.action },
        inverseAction: { type: actionType, payload: legs.inverse },
        redoAction: { type: actionType, payload: legs.redo },
    };
}

// Enabling from off: the inverse restores off expecting on, the redo enables expecting off.
const GENUINE = {
    action: { enabled: true },
    inverse: { enabled: false, expectedEnabled: true },
    redo: { enabled: true, expectedEnabled: false },
};

describe.each(ACTION_TYPES)('%s session replay contract', (actionType) => {
    it('begins an entry as a forward action that validates the whole entry', () => {
        const contract = getInternalUndoSessionReplayContracts().find(
            (candidate) => candidate.actionType === actionType
        );

        expect(contract).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(
            contract?.validateEntry?.({
                action: { type: actionType, payload: { enabled: true } },
                inverseAction: { type: actionType, payload: { enabled: false, expectedEnabled: true } },
                redoAction: { type: actionType, payload: { enabled: true, expectedEnabled: false } },
            })
        ).toBe(true);
        expect(
            contract?.validateEntry?.({
                action: { type: actionType, payload: { enabled: true } },
                inverseAction: { type: actionType, payload: { enabled: false, expectedEnabled: true } },
                redoAction: { type: actionType, payload: { enabled: false } },
            })
        ).toBe(false);
    });

    it.each([
        { name: 'enabling', legs: GENUINE },
        {
            name: 'disabling',
            legs: {
                action: { enabled: false },
                inverse: { enabled: true, expectedEnabled: false },
                redo: { enabled: false, expectedEnabled: true },
            },
        },
        {
            name: 'a forward that itself names the state it expects',
            legs: { ...GENUINE, action: { enabled: true, expectedEnabled: false } },
        },
    ])('admits a genuine entry for $name', ({ legs }) => {
        expect(validateTransportToggleSessionEntry(actionType, entryOf(actionType, legs))).toBe(true);
    });

    it.each([
        {
            name: 'the inverse restores the forward state',
            legs: { ...GENUINE, inverse: { enabled: true, expectedEnabled: true } },
        },
        { name: 'the inverse is unguarded', legs: { ...GENUINE, inverse: { enabled: false } } },
        {
            name: 'the inverse expects the wrong state',
            legs: { ...GENUINE, inverse: { enabled: false, expectedEnabled: false } },
        },
        {
            name: 'the redo writes the other state',
            legs: { ...GENUINE, redo: { enabled: false, expectedEnabled: false } },
        },
        { name: 'the redo is unguarded', legs: { ...GENUINE, redo: { enabled: true } } },
        {
            name: 'the redo expects the forward state',
            legs: { ...GENUINE, redo: { enabled: true, expectedEnabled: true } },
        },
        { name: 'the forward enabled is not a boolean', legs: { ...GENUINE, action: { enabled: 'true' } } },
        {
            name: 'the inverse expectation is not a boolean',
            legs: { ...GENUINE, inverse: { enabled: false, expectedEnabled: 'true' } },
        },
    ])('refuses a tampered entry whose $name', ({ legs }) => {
        expect(validateTransportToggleSessionEntry(actionType, entryOf(actionType, legs))).toBe(false);
    });

    it('refuses an entry whose inverse is the other toggle', () => {
        const other = actionType === 'toggleCountIn' ? 'togglePreRoll' : 'toggleCountIn';
        const entry = {
            ...entryOf(actionType, GENUINE),
            inverseAction: { type: other, payload: GENUINE.inverse },
        };

        expect(validateTransportToggleSessionEntry(actionType, entry)).toBe(false);
    });

    it('refuses an entry without an inverse or without a redo', () => {
        const { inverseAction: _inverse, ...withoutInverse } = entryOf(actionType, GENUINE);
        const { redoAction: _redo, ...withoutRedo } = entryOf(actionType, GENUINE);

        expect(validateTransportToggleSessionEntry(actionType, withoutInverse)).toBe(false);
        expect(validateTransportToggleSessionEntry(actionType, withoutRedo)).toBe(false);
    });
});
