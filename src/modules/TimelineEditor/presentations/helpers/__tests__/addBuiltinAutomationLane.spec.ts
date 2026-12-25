import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';

import { buildMissingBuiltinBaseValueAction } from '../addBuiltinAutomationLane';

const TRACK_ID = 'space-bus';

function makeDutchOvenTrack(parameterValues: Record<string, number>, overrides: Partial<Track> = {}): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Space Bus', kind: 'bus' }),
        devices: [
            {
                id: 'dutch-oven-1',
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues,
            },
        ],
        ...overrides,
    };
}

describe('buildMissingBuiltinBaseValueAction', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setTrackStoreState(structuredClone(defaultTrackState));
    });

    it('returns null for track gain, pan, and send targets', () => {
        const track = makeDutchOvenTrack({ mix: 1 });
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'gain', track })).toBeNull();
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'pan', track })).toBeNull();
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'send:bus-1', track })).toBeNull();
    });

    it('returns null when the track is missing', () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        expect(
            buildMissingBuiltinBaseValueAction({ trackId: 'missing-track', parameterId: 'dutch-oven-1:decay_eq_2' })
        ).toBeNull();
    });

    it('returns null when the target device parameter already stores a finite value', () => {
        const track = makeDutchOvenTrack({ mix: 1, decay_eq_2: 1.5 });
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
                track,
            })
        ).toBeNull();
    });

    it('returns null for external plugin targets even when parameterValues is empty', () => {
        const track: Track = {
            ...createTrack({ id: TRACK_ID, name: 'External Bus', kind: 'bus' }),
            devices: [
                {
                    id: 'ext-1',
                    name: 'External Reverb',
                    type: 'external-plugin',
                    externalInstanceId: 'inst-1',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        };
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'ext-1:42',
                track,
            })
        ).toBeNull();
    });

    it('returns null for ambiguous legacy type targets and unknown or non-automatable parameters', () => {
        const track = makeDutchOvenTrack({ mix: 1 });
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven:decay_eq_2',
                track,
            })
        ).toBeNull();
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:nonexistent_param',
                track,
            })
        ).toBeNull();
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:fdn_damping_version',
                track,
            })
        ).toBeNull();
    });

    it('returns a guarded, suppressed setDeviceParameter action with the declared default for a missing built-in key', () => {
        const track = makeDutchOvenTrack({ mix: 1 }, { frozen: true });
        setTrackStoreState({ ...defaultTrackState, tracks: [track] });

        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
            })
        ).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'dutch-oven-1',
                paramId: 'decay_eq_2',
                value: 1,
                expectedTrackId: TRACK_ID,
                expectedDeviceType: 'dutch-oven',
                expectedDeviceIds: ['dutch-oven-1'],
                expectedValuePresent: false,
                expectedTrackFrozen: true,
                automationRecordingPolicy: 'suppressed',
            },
        });
    });
});
