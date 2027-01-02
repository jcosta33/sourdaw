import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type MidiMapping } from '../../../stores/midiLearnStore';
import { bindLegacyFermenterMappings } from '../bindLegacyFermenterMappings';
import { midiLearnDependenciesHolder, setMidiLearnDependencies } from '../midiLearnDependencies';

import type { Track } from '#/modules/Arrangement/stores';

const baseTrack: Track = {
    id: 'track1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#fff',
    clips: [],
    devices: [],
    sends: [],
    midiFx: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

function makeTrack(overrides: Partial<Track>): Track {
    return { ...baseTrack, ...overrides };
}

function makeDeps(tracks: Track[]) {
    return {
        setTrackGainArrangement: vi.fn(),
        setTrackPanArrangement: vi.fn(),
        setDeviceParameter: vi.fn(),
        setFermenterMappedParam: vi.fn(),
        findFermenterDevice: (devices: Track['devices']) => devices.find((device) => device.type === 'fermenter'),
        recordAutomationValue: vi.fn(),
        getTransportIsPlaying: vi.fn(() => false),
        getTransportPlayheadPosition: vi.fn(() => 0),
        getAllTracks: vi.fn(() => tracks),
        resolveDeviceParameterRange: vi.fn(() => null),
        resolveFermenterParameterRange: vi.fn(() => null),
    };
}

describe('bindLegacyFermenterMappings', () => {
    beforeEach(() => {
        midiLearnDependenciesHolder.current = null;
    });

    afterEach(() => {
        midiLearnDependenciesHolder.current = null;
    });

    it('binds legacy fermenterGlobalParam mappings lacking deviceId to the first Fermenter', () => {
        const trackWithEq = makeTrack({
            id: 'track-eq',
            devices: [{ id: 'eq1', name: 'EQ', type: 'eq', bypassed: false, parameterValues: {} }],
        });
        const firstFermenterTrack = makeTrack({
            id: 'track-ferm-1',
            devices: [{ id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} }],
        });
        const secondFermenterTrack = makeTrack({
            id: 'track-ferm-2',
            devices: [{ id: 'ferm2', name: 'Fermenter 2', type: 'fermenter', bypassed: false, parameterValues: {} }],
        });
        setMidiLearnDependencies(makeDeps([trackWithEq, firstFermenterTrack, secondFermenterTrack]));

        const legacyMapping: MidiMapping = {
            id: 'legacy-1',
            channel: 0,
            cc: 10,
            targetType: 'fermenterGlobalParam',
            paramId: 'oscLevel',
            minValue: 0,
            maxValue: 1,
        };

        const result = bindLegacyFermenterMappings([legacyMapping]);

        expect(result.changed).toBe(true);
        expect(result.mappings).toEqual([{ ...legacyMapping, deviceId: 'ferm1' }]);
    });

    it('leaves mappings that already carry a deviceId untouched', () => {
        setMidiLearnDependencies(
            makeDeps([
                makeTrack({
                    id: 'track-ferm-1',
                    devices: [
                        { id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                }),
            ])
        );

        const nonFirstMapping: MidiMapping = {
            id: 'm-ferm2',
            channel: 0,
            cc: 11,
            targetType: 'fermenterGlobalParam',
            deviceId: 'ferm2',
            paramId: 'oscLevel',
            minValue: 0,
            maxValue: 1,
        };
        const deletedDeviceMapping: MidiMapping = {
            id: 'm-deleted',
            channel: 0,
            cc: 12,
            targetType: 'fermenterGlobalParam',
            deviceId: 'ferm-deleted',
            paramId: 'filterCutoff',
            minValue: 20,
            maxValue: 20000,
        };

        const input = [nonFirstMapping, deletedDeviceMapping];
        const result = bindLegacyFermenterMappings(input);

        expect(result.changed).toBe(false);
        expect(result.mappings).toBe(input);
    });

    it('leaves trackGain, trackPan, and deviceParam mappings untouched', () => {
        setMidiLearnDependencies(
            makeDeps([
                makeTrack({
                    id: 'track-ferm-1',
                    devices: [
                        { id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                }),
            ])
        );

        const input: MidiMapping[] = [
            { id: 'm-gain', channel: 0, cc: 1, targetType: 'trackGain', trackId: 't1', minValue: 0, maxValue: 1 },
            { id: 'm-pan', channel: 0, cc: 2, targetType: 'trackPan', trackId: 't1', minValue: -50, maxValue: 50 },
            {
                id: 'm-dev',
                channel: 0,
                cc: 3,
                targetType: 'deviceParam',
                trackId: 't1',
                deviceId: 'd1',
                paramId: 'gain',
                minValue: 0,
                maxValue: 1,
            },
        ];

        const result = bindLegacyFermenterMappings(input);

        expect(result.changed).toBe(false);
        expect(result.mappings).toBe(input);
    });

    it('returns changed: false when no Fermenter exists in the project', () => {
        setMidiLearnDependencies(makeDeps([baseTrack]));

        const input: MidiMapping[] = [
            {
                id: 'legacy-1',
                channel: 0,
                cc: 10,
                targetType: 'fermenterGlobalParam',
                paramId: 'oscLevel',
                minValue: 0,
                maxValue: 1,
            },
        ];

        const result = bindLegacyFermenterMappings(input);

        expect(result.changed).toBe(false);
        expect(result.mappings).toBe(input);
    });

    it('returns changed: false when midiLearnDependenciesHolder.current is null', () => {
        const input: MidiMapping[] = [
            {
                id: 'legacy-1',
                channel: 0,
                cc: 10,
                targetType: 'fermenterGlobalParam',
                paramId: 'oscLevel',
                minValue: 0,
                maxValue: 1,
            },
        ];

        const result = bindLegacyFermenterMappings(input);

        expect(result.changed).toBe(false);
        expect(result.mappings).toBe(input);
    });
});
