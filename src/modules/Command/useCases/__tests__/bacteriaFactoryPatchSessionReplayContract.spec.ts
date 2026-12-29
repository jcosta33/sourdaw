import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getBacteriaHandlers } from '#/modules/Bacteria/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

type FactoryPatchAction = Extract<AppAction, { type: 'setBacteriaFactoryPatch' }>;
type Payload = FactoryPatchAction['payload'];

function capture(deviceStateDataKeys?: readonly string[]): Payload {
    const payload: Payload = {
        trackId: 'track-1',
        deviceId: 'bacteria-1',
        deviceIds: ['bacteria-1'],
        label: 'Load Bitcrush Cascade',
        before: { name: 'Init', deviceState: null, parameterValues: { mix: 0.25, bandCount: 1 } },
        after: { name: 'Bitcrush Cascade', deviceState: null, parameterValues: { mix: 0.5, bandCount: 1 } },
    };
    if (deviceStateDataKeys === undefined) {
        return payload;
    }
    return { ...payload, deviceStateDataKeys };
}

function entryOf(payload: Payload) {
    const action: FactoryPatchAction = { type: 'setBacteriaFactoryPatch', payload };
    const inverseAction: FactoryPatchAction = {
        type: 'setBacteriaFactoryPatch',
        payload: { ...payload, before: payload.after, after: payload.before },
    };
    return { action, inverseAction, redoAction: action };
}

beforeAll(() => {
    registerHandlerMap(getBacteriaHandlers());
});

afterAll(() => {
    clearHandlerRegistry();
});

describe('setBacteriaFactoryPatch session replay contract', () => {
    const contract = getInternalUndoSessionReplayContracts().find(
        (candidate) => candidate.actionType === 'setBacteriaFactoryPatch'
    );

    it('is a forward contract that binds the handler capture validator', () => {
        expect(contract).toMatchObject({ role: 'forward', operationVersion: 1 });
    });

    it('admits both the field-scoped seven-key capture and the legacy six-key capture', () => {
        const modern = capture(['modAssignments']);
        const legacy = capture();

        expect(Object.keys(modern)).toHaveLength(7);
        expect(Object.keys(legacy)).toHaveLength(6);
        expect(contract?.validateArguments(modern)).toBe(true);
        expect(contract?.validateArguments(legacy)).toBe(true);
        expect(contract?.validateEntry?.(entryOf(modern))).toBe(true);
        expect(contract?.validateEntry?.(entryOf(legacy))).toBe(true);
    });

    it('rejects a capture whose scope is not the owner-owned field list', () => {
        expect(contract?.validateArguments(capture(['snapshots']))).toBe(false);
        expect(contract?.validateArguments(capture(['modAssignments', 'snapshots']))).toBe(false);
    });

    it('rejects an entry whose inverse does not swap the captured legs', () => {
        const legacy = entryOf(capture());
        expect(
            contract?.validateEntry?.({
                ...legacy,
                inverseAction: { ...legacy.action, payload: { ...capture(), trackId: 'other-track' } },
            })
        ).toBe(false);
    });
});
