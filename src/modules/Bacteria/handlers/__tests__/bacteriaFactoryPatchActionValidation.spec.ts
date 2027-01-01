import { describe, expect, it } from 'vitest';

import { type BacteriaFactoryPatchAction } from '../../events/bacteriaAppActions';
import { resolveBacteriaFactoryPatchDeviceStateDataKeys } from '../../models/BacteriaFactoryPatchDeviceState';
import {
    invertBacteriaFactoryPatch,
    isBacteriaFactoryPatchSessionEntry,
    validBacteriaFactoryPatchCapture,
} from '../bacteriaFactoryPatchActionValidation';

type Payload = BacteriaFactoryPatchAction['payload'];

function capture(deviceStateDataKeys?: readonly string[]): Payload {
    const parameterValues = { mix: 0.25, bandCount: 1 };
    const payload: Payload = {
        trackId: 'track-1',
        deviceId: 'bacteria-1',
        deviceIds: ['bacteria-1'],
        label: 'Load Bitcrush Cascade',
        before: { name: 'Init', deviceState: null, parameterValues },
        after: { name: 'Bitcrush Cascade', deviceState: null, parameterValues },
    };
    if (deviceStateDataKeys === undefined) {
        return payload;
    }
    return { ...payload, deviceStateDataKeys };
}

function entryOf(payload: Payload) {
    const action: BacteriaFactoryPatchAction = { type: 'setBacteriaFactoryPatch', payload };
    return { action, inverseAction: invertBacteriaFactoryPatch(action), redoAction: action };
}

describe('validBacteriaFactoryPatchCapture', () => {
    it('admits the field-scoped seven-key capture', () => {
        const payload = capture(['modAssignments']);

        expect(Object.keys(payload)).toHaveLength(7);
        expect(validBacteriaFactoryPatchCapture(payload)).toBe(true);
    });

    it('admits a capture that owns none of the device state, and keeps it that way', () => {
        const payload = capture([]);

        expect(validBacteriaFactoryPatchCapture(payload)).toBe(true);
        expect(resolveBacteriaFactoryPatchDeviceStateDataKeys(payload.deviceStateDataKeys)).toEqual([]);
    });

    it('admits the legacy six-key capture and resolves its omitted scope to the owner default', () => {
        const legacy = capture();

        expect(Object.keys(legacy)).toHaveLength(6);
        expect(validBacteriaFactoryPatchCapture(legacy)).toBe(true);
        expect(resolveBacteriaFactoryPatchDeviceStateDataKeys(legacy.deviceStateDataKeys)).toEqual(['modAssignments']);
    });

    it.each([
        ['a foreign field scope', capture(['snapshots'])],
        ['a scope that appends a sibling', capture(['modAssignments', 'snapshots'])],
        ['an explicit undefined scope', { ...capture(), deviceStateDataKeys: undefined }],
        ['an unlisted extra key', { ...capture(), extra: true }],
        ['a missing capture label', { ...capture(), label: undefined }],
    ])('rejects %s', (_name, payload) => {
        expect(validBacteriaFactoryPatchCapture(payload)).toBe(false);
    });

    it('validates the whole session entry for both modern and legacy captures', () => {
        const modern = entryOf(capture(['modAssignments']));
        const legacy = entryOf(capture());

        expect(isBacteriaFactoryPatchSessionEntry(modern)).toBe(true);
        expect(isBacteriaFactoryPatchSessionEntry(legacy)).toBe(true);
        expect(
            isBacteriaFactoryPatchSessionEntry({
                ...legacy,
                inverseAction: invertBacteriaFactoryPatch({
                    type: 'setBacteriaFactoryPatch',
                    payload: capture(['snapshots']),
                }),
            })
        ).toBe(false);
    });

    it('inverts a legacy capture without inventing a scope it did not record', () => {
        const action: BacteriaFactoryPatchAction = {
            type: 'setBacteriaFactoryPatch',
            payload: capture(),
        };

        const inverse = invertBacteriaFactoryPatch(action);

        expect(Object.hasOwn(inverse.payload, 'deviceStateDataKeys')).toBe(false);
        expect(inverse.payload.before).toBe(action.payload.after);
        expect(inverse.payload.after).toBe(action.payload.before);
    });
});
