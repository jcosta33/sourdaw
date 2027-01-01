import { describe, expect, expectTypeOf, it } from 'vitest';

import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';

import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../trackEligibility';

const ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES = {
    acceptsClipAdd: true,
    acceptsClipUpdate: true,
    acceptsArm: true,
    acceptsRecording: true,
    acceptsDeviceAdd: true,
    acceptsDeviceUpdate: true,
    acceptsMidiFxAdd: true,
    acceptsMidiFxUpdate: true,
    acceptsInput: true,
    acceptsMonitoring: true,
    acceptsSend: true,
    acceptsOutput: true,
    acceptsRoutingEndpoint: true,
    acceptsFreeze: true,
    acceptsBounce: true,
} as const;

describe('getTrackEligibility', () => {
    it('accepts only current production kinds plus dormant VCA at the public type boundary', () => {
        expectTypeOf<Parameters<typeof getTrackEligibility>[0]>().toEqualTypeOf<
            'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca'
        >();
    });

    it.each([
        [
            'audio',
            {
                ...ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES,
                removesMidiFxProjectResidue: false,
                rendersTrackContent: true,
                createsLiveStrip: true,
                createsOfflineStrip: true,
                exportsStem: true,
            },
        ],
        [
            'midi',
            {
                ...ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES,
                removesMidiFxProjectResidue: true,
                rendersTrackContent: true,
                createsLiveStrip: true,
                createsOfflineStrip: true,
                exportsStem: true,
            },
        ],
        [
            'bus',
            {
                ...ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES,
                acceptsFreeze: false,
                removesMidiFxProjectResidue: false,
                rendersTrackContent: false,
                createsLiveStrip: true,
                createsOfflineStrip: true,
                exportsStem: true,
            },
        ],
        [
            'master',
            {
                ...ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES,
                acceptsArm: false,
                acceptsRecording: false,
                removesMidiFxProjectResidue: false,
                rendersTrackContent: false,
                createsLiveStrip: true,
                createsOfflineStrip: true,
                exportsStem: false,
            },
        ],
        [
            'folder',
            {
                ...ELIGIBLE_FOR_ALL_AUDIO_BEARING_WRITES,
                removesMidiFxProjectResidue: false,
                rendersTrackContent: false,
                createsLiveStrip: false,
                createsOfflineStrip: false,
                exportsStem: false,
            },
        ],
    ] as const)('preserves the frozen %s row', (kind, expected) => {
        expect(getTrackEligibility(kind)).toEqual(expected);
    });

    it('denies dormant VCA audio-bearing writes and allocation while retaining MIDI FX residue cleanup', () => {
        expect(getTrackEligibility('vca')).toEqual({
            acceptsClipAdd: false,
            acceptsClipUpdate: false,
            acceptsArm: false,
            acceptsRecording: false,
            acceptsDeviceAdd: false,
            acceptsDeviceUpdate: false,
            acceptsMidiFxAdd: false,
            acceptsMidiFxUpdate: false,
            removesMidiFxProjectResidue: true,
            acceptsInput: false,
            acceptsMonitoring: false,
            acceptsSend: false,
            acceptsOutput: false,
            acceptsRoutingEndpoint: false,
            acceptsFreeze: false,
            acceptsBounce: false,
            rendersTrackContent: false,
            createsLiveStrip: false,
            createsOfflineStrip: false,
            exportsStem: false,
        });
    });

    it('denies an unexpected runtime kind instead of making it audio eligible', () => {
        const eligibility: unknown = Reflect.apply(getTrackEligibility, undefined, ['future-track-kind']);

        expect(eligibility).toEqual(getTrackEligibility('vca'));
    });
});

describe('shouldCreateLiveTrackStrip', () => {
    type StripTrack = Parameters<typeof shouldCreateLiveTrackStrip>[0];

    function createsStrip(track: StripTrack): boolean {
        return shouldCreateLiveTrackStrip(track, hostsPadOutputs);
    }

    it('distinguishes an ordinary folder from a Toaster folder', () => {
        expect(createsStrip({ kind: 'folder', devices: [] })).toBe(false);
        expect(createsStrip({ kind: 'folder', devices: [{ type: 'toaster' }] })).toBe(true);
    });

    it.each(['builtin-eq', 'levain', 'external-plugin', '', 'Toaster', 'TOASTER', 'constructor', '__proto__'])(
        'does not give a folder a live strip for a %j device',
        (type) => {
            expect(createsStrip({ kind: 'folder', devices: [{ type }] })).toBe(false);
        }
    );

    it('gives a folder a live strip when Toaster sits among other devices', () => {
        expect(createsStrip({ kind: 'folder', devices: [{ type: 'builtin-eq' }, { type: 'toaster' }] })).toBe(true);
    });

    it('does not revive a dormant VCA from Toaster residue', () => {
        expect(createsStrip({ kind: 'vca', devices: [{ type: 'toaster' }] })).toBe(false);
    });

    it('asks the supplied pad-output answer about each device type of a folder', () => {
        const asked: string[] = [];
        const answer = (deviceType: string): boolean => {
            asked.push(deviceType);
            return deviceType === 'a-pad-host';
        };

        expect(
            shouldCreateLiveTrackStrip({ kind: 'folder', devices: [{ type: 'x' }, { type: 'a-pad-host' }] }, answer)
        ).toBe(true);
        expect(asked).toEqual(['x', 'a-pad-host']);
    });

    it('does not ask the pad-output answer for a kind that already has a live strip', () => {
        const answer = (): boolean => {
            throw new Error('asked');
        };

        expect(shouldCreateLiveTrackStrip({ kind: 'audio', devices: [{ type: 'toaster' }] }, answer)).toBe(true);
        expect(shouldCreateLiveTrackStrip({ kind: 'vca', devices: [{ type: 'toaster' }] }, answer)).toBe(false);
    });
});
