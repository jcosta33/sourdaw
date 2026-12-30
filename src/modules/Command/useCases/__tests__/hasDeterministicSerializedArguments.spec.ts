import { describe, expect, it } from 'vitest';

import { type AppActionType } from '#/utils/handlerContract';

import { undoEntryStoresCommandIdByActionType } from '../../models/UndoEntryCommandIdPolicy';
import { hasDeterministicSerializedArguments } from '../hasDeterministicSerializedArguments';

const allActionTypes = Object.keys(undoEntryStoresCommandIdByActionType) as AppActionType[];

const actionTypesRefusingEmptyArguments = [
    'addTrack',
    'createBus',
    'duplicateClip',
    'duplicateClipToNextBar',
    'duplicateTrack',
    'editMixerSnapshot',
    'applyMixerSnapshot',
    'recordHostedParameterTouch',
];

describe('hasDeterministicSerializedArguments', () => {
    it('applies no check to an inherited object property name read from an untrusted envelope', () => {
        const operation: AppActionType = JSON.parse('"constructor"');

        expect(hasDeterministicSerializedArguments(operation, {})).toBe(true);
    });

    it('refuses exactly the action types requiring minted arguments or unavailable for serialization', () => {
        const refusing = allActionTypes.filter((type) => !hasDeterministicSerializedArguments(type, {}));

        expect(new Set(refusing)).toEqual(new Set(actionTypesRefusingEmptyArguments));
    });

    it('accepts an addTrack and a createBus that carry every minted argument', () => {
        expect(
            hasDeterministicSerializedArguments('addTrack', {
                id: 'track-1',
                initialAlternativeId: 'alt-1',
                color: '#fff',
                kind: 'audio',
            })
        ).toBe(true);
        expect(
            hasDeterministicSerializedArguments('createBus', {
                busId: 'bus-1',
                initialAlternativeId: 'alt-1',
                color: '#fff',
            })
        ).toBe(true);
    });

    it('requires a midi track to carry its initial device id', () => {
        const midiTrack = { id: 'track-1', initialAlternativeId: 'alt-1', color: '#fff', kind: 'midi' };

        expect(hasDeterministicSerializedArguments('addTrack', midiTrack)).toBe(false);
        expect(hasDeterministicSerializedArguments('addTrack', { ...midiTrack, initialDeviceId: 'device-1' })).toBe(
            true
        );
    });

    it('refuses a blank minted argument', () => {
        expect(
            hasDeterministicSerializedArguments('createBus', {
                busId: '  ',
                initialAlternativeId: 'alt-1',
                color: '#fff',
            })
        ).toBe(false);
    });

    it('never accepts a duplicate, whatever it carries', () => {
        for (const type of ['duplicateClip', 'duplicateClipToNextBar', 'duplicateTrack'] as const) {
            expect(hasDeterministicSerializedArguments(type, { id: 'x', clipId: 'y' }), type).toBe(false);
        }
    });
    it('never turns a serialized hosted receipt index into replay authority', () => {
        expect(
            hasDeterministicSerializedArguments('recordHostedParameterTouch', {
                receiptId: 1,
                trackId: 'track',
                parameterId: 'device:4',
                laneId: 'lane',
            })
        ).toBe(false);
    });
});
