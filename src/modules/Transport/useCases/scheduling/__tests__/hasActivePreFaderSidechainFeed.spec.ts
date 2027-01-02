import { afterEach, describe, expect, it } from 'vitest';

import { type Device, type Track } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { collectPreFaderSidechainSourceIds } from '../hasActivePreFaderSidechainFeed';

function makeDevice(overrides: Partial<Device> = {}): Device {
    return {
        id: 'sc-1',
        name: 'Sidechain',
        type: 'builtin-sidechain-compressor',
        bypassed: false,
        parameterValues: {},
        ...overrides,
    };
}

function makeTargetTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'target',
        name: 'Target',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [makeDevice()],
        sends: [],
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
        midiFx: [],
        ...overrides,
    };
}

describe('collectPreFaderSidechainSourceIds', () => {
    afterEach(() => {
        sidechainStore.set({ routes: [] });
    });

    it('returns empty set when store is null or holds no routes', () => {
        sidechainStore.set(null);
        expect(collectPreFaderSidechainSourceIds([makeTargetTrack()])).toEqual(new Set());

        sidechainStore.set({ routes: [] });
        expect(collectPreFaderSidechainSourceIds([makeTargetTrack()])).toEqual(new Set());
    });

    it('includes pre-fader sources targeting live non-bypassed devices and excludes post-fader or dead targets', () => {
        const liveTarget = makeTargetTrack({ id: 'live-target', devices: [makeDevice({ id: 'sc-live' })] });
        const bypassedTarget = makeTargetTrack({
            id: 'bypassed-target',
            devices: [makeDevice({ id: 'sc-bypassed', bypassed: true })],
        });
        const disabledTarget = makeTargetTrack({
            id: 'disabled-target',
            disabled: true,
            devices: [makeDevice({ id: 'sc-disabled' })],
        });

        sidechainStore.set({
            routes: [
                {
                    id: 'r-pre-live',
                    sourceTrackId: 'src-pre',
                    targetTrackId: 'live-target',
                    targetDeviceId: 'sc-live',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
                {
                    id: 'r-post-live',
                    sourceTrackId: 'src-post',
                    targetTrackId: 'live-target',
                    targetDeviceId: 'sc-live',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'post-fader',
                },
                {
                    id: 'r-pre-bypassed',
                    sourceTrackId: 'src-bypassed',
                    targetTrackId: 'bypassed-target',
                    targetDeviceId: 'sc-bypassed',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
                {
                    id: 'r-pre-disabled',
                    sourceTrackId: 'src-disabled',
                    targetTrackId: 'disabled-target',
                    targetDeviceId: 'sc-disabled',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
                {
                    id: 'r-pre-missing-device',
                    sourceTrackId: 'src-missing',
                    targetTrackId: 'live-target',
                    targetDeviceId: 'missing-dev',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });

        expect(collectPreFaderSidechainSourceIds([liveTarget, bypassedTarget, disabledTarget])).toEqual(
            new Set(['src-pre'])
        );
    });
});
