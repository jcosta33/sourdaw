import { beforeEach, describe, expect, it } from 'vitest';

import { midiLearnStore, type MidiMapping } from '../../../stores/midiLearnStore';
import { findMappingsForTarget } from '../findMappingsForTarget';

const baseMapping: MidiMapping = {
    id: 'm1',
    channel: 0,
    cc: 71,
    targetType: 'deviceParam',
    trackId: 't1',
    deviceId: 'd1',
    paramId: 'cutoff',
    minValue: 0,
    maxValue: 1,
};

describe('findMappingsForTarget', () => {
    beforeEach(() => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: false,
            learningTarget: null,
        });
    });

    it('returns an empty array when the store value is null', () => {
        midiLearnStore.set(null);

        expect(findMappingsForTarget({ targetType: 'trackGain', trackId: 't1' })).toEqual([]);
    });

    it('returns an empty array when no mapping matches', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [{ ...baseMapping, targetType: 'trackPan', deviceId: undefined, paramId: undefined }],
            isLearning: false,
            learningTarget: null,
        });

        expect(findMappingsForTarget({ targetType: 'trackGain', trackId: 't1' })).toEqual([]);
    });

    it('returns only mappings matching targetType, trackId, deviceId, and paramId in order', () => {
        const firstMatch: MidiMapping = { ...baseMapping, id: 'match-1', channel: 0, cc: 71 };
        const secondMatch: MidiMapping = { ...baseMapping, id: 'match-2', channel: 1, cc: 72 };
        const wrongTargetType: MidiMapping = { ...baseMapping, id: 'wrong-type', targetType: 'trackGain' };
        const wrongTrack: MidiMapping = { ...baseMapping, id: 'wrong-track', trackId: 't2' };
        const wrongDevice: MidiMapping = { ...baseMapping, id: 'wrong-device', deviceId: 'd2' };
        const wrongParam: MidiMapping = { ...baseMapping, id: 'wrong-param', paramId: 'resonance' };

        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [firstMatch, wrongTargetType, wrongTrack, wrongDevice, wrongParam, secondMatch],
            isLearning: false,
            learningTarget: null,
        });

        expect(
            findMappingsForTarget({
                targetType: 'deviceParam',
                trackId: 't1',
                deviceId: 'd1',
                paramId: 'cutoff',
            })
        ).toEqual([firstMatch, secondMatch]);
    });

    it('distinguishes fermenterGlobalParam mappings by deviceId including legacy undefined', () => {
        const ferm1Mapping: MidiMapping = {
            ...baseMapping,
            id: 'ferm1-map',
            targetType: 'fermenterGlobalParam',
            trackId: undefined,
            deviceId: 'ferm1',
            paramId: 'oscLevel',
        };
        const ferm2Mapping: MidiMapping = {
            ...baseMapping,
            id: 'ferm2-map',
            channel: 1,
            cc: 72,
            targetType: 'fermenterGlobalParam',
            trackId: undefined,
            deviceId: 'ferm2',
            paramId: 'oscLevel',
        };
        const legacyMapping: MidiMapping = {
            ...baseMapping,
            id: 'legacy-map',
            channel: 2,
            cc: 73,
            targetType: 'fermenterGlobalParam',
            trackId: undefined,
            deviceId: undefined,
            paramId: 'oscLevel',
        };

        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [ferm1Mapping, ferm2Mapping, legacyMapping],
            isLearning: false,
            learningTarget: null,
        });

        expect(
            findMappingsForTarget({
                targetType: 'fermenterGlobalParam',
                deviceId: 'ferm1',
                paramId: 'oscLevel',
            })
        ).toEqual([ferm1Mapping]);
        expect(
            findMappingsForTarget({
                targetType: 'fermenterGlobalParam',
                deviceId: 'ferm2',
                paramId: 'oscLevel',
            })
        ).toEqual([ferm2Mapping]);
        expect(
            findMappingsForTarget({
                targetType: 'fermenterGlobalParam',
                deviceId: undefined,
                paramId: 'oscLevel',
            })
        ).toEqual([legacyMapping]);
    });
});
