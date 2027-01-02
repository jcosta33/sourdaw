import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultMidiLearnState, midiLearnStore } from '../../stores/midiLearnStore';
import { handleMidiMessage } from '../midiLearn/handleMidiMessage';
import { midiLearnDependenciesHolder, setMidiLearnDependencies } from '../midiLearn/midiLearnDependencies';
import { restoreMidiLearnSnapshot } from '../restoreMidiLearnSnapshot';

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

describe('restoreMidiLearnSnapshot', () => {
    const setFermenterMappedParam = vi.fn();
    const getAllTracks = vi.fn((): Track[] => []);

    beforeEach(() => {
        vi.clearAllMocks();
        midiLearnDependenciesHolder.current = null;
        midiLearnStore.set(defaultMidiLearnState);
    });

    afterEach(() => {
        midiLearnDependenciesHolder.current = null;
        midiLearnStore.set(defaultMidiLearnState);
    });

    function wireDeps(tracks: Track[]): void {
        getAllTracks.mockReturnValue(tracks);
        setMidiLearnDependencies({
            setTrackGainArrangement: vi.fn(),
            setTrackPanArrangement: vi.fn(),
            setDeviceParameter: vi.fn(),
            setFermenterMappedParam,
            findFermenterDevice: (devices) => devices.find((device) => device.type === 'fermenter'),
            recordAutomationValue: vi.fn(),
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks,
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
    }

    it('binds a legacy snapshot to the first Fermenter once so reordering tracks preserves its target', () => {
        const track1 = makeTrack({
            id: 'track-1',
            devices: [{ id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} }],
        });
        const track2 = makeTrack({
            id: 'track-2',
            devices: [{ id: 'ferm2', name: 'Fermenter 2', type: 'fermenter', bypassed: false, parameterValues: {} }],
        });
        wireDeps([track1, track2]);

        restoreMidiLearnSnapshot({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'legacy-map',
                    channel: 0,
                    cc: 14,
                    targetType: 'fermenterGlobalParam',
                    paramId: 'oscLevel',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });

        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({ id: 'legacy-map', deviceId: 'ferm1' }),
        ]);

        // Reorder tracks so ferm2 appears first; the bound mapping still drives ferm1.
        getAllTracks.mockReturnValue([track2, track1]);
        handleMidiMessage(0, 14, 127);

        expect(setFermenterMappedParam).toHaveBeenCalledExactlyOnceWith({
            deviceId: 'ferm1',
            paramId: 'oscLevel',
            value: 1,
        });
    });

    it('does not rebind a snapshot mapping that already carries a deleted deviceId', () => {
        const track1 = makeTrack({
            id: 'track-1',
            devices: [{ id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} }],
        });
        wireDeps([track1]);

        restoreMidiLearnSnapshot({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'deleted-map',
                    channel: 0,
                    cc: 14,
                    targetType: 'fermenterGlobalParam',
                    deviceId: 'deleted',
                    paramId: 'oscLevel',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });

        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({ id: 'deleted-map', deviceId: 'deleted' }),
        ]);
    });

    it('restores cleanly without throwing when deps are uninitialized or no Fermenter exists', () => {
        const legacySnapshot = {
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'legacy-map',
                    channel: 0,
                    cc: 14,
                    targetType: 'fermenterGlobalParam',
                    paramId: 'oscLevel',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        };

        expect(() => restoreMidiLearnSnapshot(legacySnapshot)).not.toThrow();
        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({ id: 'legacy-map', deviceId: undefined }),
        ]);

        wireDeps([baseTrack]);
        expect(() => restoreMidiLearnSnapshot(legacySnapshot)).not.toThrow();
        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({ id: 'legacy-map', deviceId: undefined }),
        ]);
    });
});
