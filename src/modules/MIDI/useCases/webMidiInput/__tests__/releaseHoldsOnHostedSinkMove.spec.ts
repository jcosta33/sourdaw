import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';

import { destroyWebMidi } from '../destroyWebMidi';
import { disposeWebMidiSubscriptions } from '../disposeWebMidiSubscriptions';
import { hostedSinkMoveState } from '../hostedSinkMoveState';
import { releaseHoldsOnHostedSinkMove } from '../releaseHoldsOnHostedSinkMove';
import { subscribeToHostedSinkMove } from '../subscribeToHostedSinkMove';

const target_track_id = vi.hoisted(() => ({ value: 'track-1' }));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

vi.mock('../../../repositories/webMidi/lifecycle/destroyWebMidi', () => ({
    destroyWebMidi: vi.fn(),
}));

type AudioEngine = ReturnType<(typeof import('#/modules/AudioEngine/useCases'))['readAudioEngine']>;
type TeardownEngine = Pick<AudioEngine, 'getTrackStrip'>;

type DeviceFixture = Readonly<{ id: string; type: string; externalInstanceId?: string }>;
type TrackFixture = Readonly<{ id: string; parentId?: string; devices: readonly DeviceFixture[] }>;

const PLUGIN_A: DeviceFixture = { id: 'plugin-a', type: 'external-plugin', externalInstanceId: 'i-a' };
const PLUGIN_B: DeviceFixture = { id: 'plugin-b', type: 'external-plugin', externalInstanceId: 'i-b' };

function create_device(fixture: DeviceFixture): Device {
    const device: Device = {
        id: fixture.id,
        name: fixture.type,
        type: fixture.type,
        bypassed: false,
        parameterValues: {},
    };
    if (fixture.externalInstanceId !== undefined) {
        device.externalInstanceId = fixture.externalInstanceId;
    }
    return device;
}

function create_track(fixture: TrackFixture): Track {
    return {
        id: fixture.id,
        name: fixture.id,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: fixture.devices.map(create_device),
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: fixture.parentId ?? null,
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
}

function set_tracks(fixtures: readonly TrackFixture[]): void {
    trackStore.set({ tracks: fixtures.map(create_track), selectedTrackId: fixtures[0]?.id ?? null, ghostClips: [] });
}

describe('releaseHoldsOnHostedSinkMove (#7685)', () => {
    const release = vi.fn<(request: Record<string, unknown>) => Promise<void>>(async () => undefined);

    beforeEach(() => {
        release.mockClear();
        target_track_id.value = 'track-1';
        hostedSinkMoveState.sink = null;
        injectDependencies(releaseHoldsOnHostedSinkMove, {
            releaseNativeLiveHolds: release,
            takesCarriedNativeNotes: () => false,
        });
    });

    afterEach(() => {
        disposeWebMidiSubscriptions();
        set_tracks([]);
    });

    it('takes the first reading as the sink standing now and releases nothing', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);

        releaseHoldsOnHostedSinkMove();

        expect(release).not.toHaveBeenCalled();
    });

    it('releases every hold on every channel when the target moves to another hosted instrument', () => {
        set_tracks([
            { id: 'track-1', devices: [PLUGIN_A] },
            { id: 'track-2', devices: [PLUGIN_B] },
        ]);
        releaseHoldsOnHostedSinkMove();

        target_track_id.value = 'track-2';
        releaseHoldsOnHostedSinkMove();

        expect(release.mock.calls).toEqual([[{}]]);
    });

    it('releases when the target moves to a track with no hosted instrument, and not when it comes back', () => {
        set_tracks([
            { id: 'track-1', devices: [PLUGIN_A] },
            { id: 'track-2', devices: [] },
        ]);
        releaseHoldsOnHostedSinkMove();

        target_track_id.value = 'track-2';
        releaseHoldsOnHostedSinkMove();
        expect(release).toHaveBeenCalledTimes(1);

        target_track_id.value = 'track-1';
        releaseHoldsOnHostedSinkMove();
        expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases when a device added ahead of the hosted one takes the sink', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
        releaseHoldsOnHostedSinkMove();

        set_tracks([{ id: 'track-1', devices: [PLUGIN_B, PLUGIN_A] }]);
        releaseHoldsOnHostedSinkMove();

        expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases when the hosted device is removed', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
        releaseHoldsOnHostedSinkMove();

        set_tracks([{ id: 'track-1', devices: [] }]);
        releaseHoldsOnHostedSinkMove();

        expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases when the target track is deleted', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
        releaseHoldsOnHostedSinkMove();

        set_tracks([]);
        releaseHoldsOnHostedSinkMove();

        expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases nothing for an edit that leaves the sink where it was', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
        releaseHoldsOnHostedSinkMove();

        set_tracks([{ id: 'track-1', devices: [PLUGIN_A, { id: 'eq-1', type: 'equalizer' }] }]);
        releaseHoldsOnHostedSinkMove();

        expect(release).not.toHaveBeenCalled();
    });

    it('releases nothing when the target moves to a pad child of the track that holds the sink', () => {
        set_tracks([
            { id: 'pad-parent', devices: [{ id: 'toaster-1', type: 'toaster' }, PLUGIN_A] },
            { id: 'pad-child', parentId: 'pad-parent', devices: [] },
        ]);
        target_track_id.value = 'pad-parent';
        releaseHoldsOnHostedSinkMove();

        target_track_id.value = 'pad-child';
        releaseHoldsOnHostedSinkMove();

        expect(release).not.toHaveBeenCalled();
    });

    it('records the sink the project gives as a track and device id, nothing the engine holds', () => {
        set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);

        releaseHoldsOnHostedSinkMove();

        expect(hostedSinkMoveState.sink).toEqual({ trackId: 'track-1', deviceId: 'plugin-a' });
    });

    describe('watching the project', () => {
        it('releases when a track edit moves the sink', () => {
            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
            subscribeToHostedSinkMove();
            expect(release).not.toHaveBeenCalled();

            set_tracks([{ id: 'track-1', devices: [PLUGIN_B, PLUGIN_A] }]);

            expect(release.mock.calls).toEqual([[{}]]);
        });

        it('releases nothing for a track edit that keeps the sink', () => {
            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
            subscribeToHostedSinkMove();

            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);

            expect(release).not.toHaveBeenCalled();
        });

        it('releases nothing for track edits that leave the sink alone', () => {
            const target = create_track({ id: 'track-1', devices: [PLUGIN_A] });
            const other = create_track({ id: 'track-2', devices: [PLUGIN_B] });
            trackStore.set({ tracks: [target, other], selectedTrackId: 'track-1', ghostClips: [] });
            subscribeToHostedSinkMove();

            trackStore.set({
                tracks: [{ ...target, name: 'Lead' }, other],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            trackStore.set({
                tracks: [{ ...target, name: 'Lead', color: '#ff0000' }, other],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            trackStore.set({
                tracks: [{ ...target, name: 'Lead', color: '#ff0000', gain: 0.5 }, other],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });
            trackStore.set({
                tracks: [
                    { ...target, name: 'Lead', color: '#ff0000', gain: 0.5 },
                    { ...other, name: 'Pad' },
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });

            expect(release).not.toHaveBeenCalled();
        });

        it('subscribes once however often it is asked to', () => {
            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
            subscribeToHostedSinkMove();
            subscribeToHostedSinkMove();

            set_tracks([{ id: 'track-1', devices: [] }]);

            expect(release).toHaveBeenCalledTimes(1);
        });

        // The subscription outlives a teardown, so an edit made after it reads
        // the sink the earlier input reached unless the teardown forgot it.
        it('forgets the sink at teardown, so a later edit does not release for input that was torn down', () => {
            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
            subscribeToHostedSinkMove();
            const engine: TeardownEngine = { getTrackStrip: vi.fn() };
            injectDependencies(destroyWebMidi, {
                audioEngine: engine,
                releaseNativeLiveHolds: release,
                discardNativeLiveHoldReleases: async () => undefined,
            });

            destroyWebMidi();
            release.mockClear();
            subscribeToHostedSinkMove();
            set_tracks([{ id: 'track-1', devices: [] }]);

            expect(release).not.toHaveBeenCalled();
        });

        it('stops watching once the subscriptions are disposed', () => {
            set_tracks([{ id: 'track-1', devices: [PLUGIN_A] }]);
            subscribeToHostedSinkMove();
            disposeWebMidiSubscriptions();

            set_tracks([{ id: 'track-1', devices: [] }]);

            expect(release).not.toHaveBeenCalled();
        });
    });
});
