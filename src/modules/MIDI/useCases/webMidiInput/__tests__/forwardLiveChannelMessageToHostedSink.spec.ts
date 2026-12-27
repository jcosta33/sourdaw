import { beforeEach, describe, expect, it, vi } from 'vitest';

import { forwardLiveChannelMessageToHostedSink } from '../forwardLiveChannelMessageToHostedSink';

import type { Device, Track, TrackStoreState } from '#/modules/Arrangement/stores';

const target_track_id = vi.hoisted(() => ({ value: 'track-1' }));
const logger_warn = vi.hoisted(() => vi.fn());

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: logger_warn, error: vi.fn(), info: vi.fn() } }));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => target_track_id.value,
}));

type ForwardDependencies = Parameters<typeof forwardLiveChannelMessageToHostedSink>[0];
type SendResult = ReturnType<ForwardDependencies['sendNativeLiveMidiChannel']>;

const HOSTED_PLUGIN = { id: 'plugin-1', type: 'external-plugin', externalInstanceId: 'i-1' };
const MOD_WHEEL = { kind: 'control-change', controller: 1, value: 40 } as const;
const SUSTAIN_PRESS = { kind: 'control-change', controller: 64, value: 127 } as const;

type TrackFixture = Readonly<{
    id: string;
    parentId?: string;
    devices: ReadonlyArray<Readonly<{ id: string; type: string; externalInstanceId?: string }>>;
}>;

function create_device(fixture: TrackFixture['devices'][number]): Device {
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

function tracks_state(fixtures: readonly TrackFixture[]): TrackStoreState {
    const tracks = fixtures.map(create_track);
    return { tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] };
}

function track_state(devices: TrackFixture['devices']) {
    return tracks_state([{ id: 'track-1', devices }]);
}

function make_dependencies(
    send: ForwardDependencies['sendNativeLiveMidiChannel'],
    overrides: Partial<ForwardDependencies> = {}
): ForwardDependencies {
    return {
        getTrackStoreState: () => track_state([HOSTED_PLUGIN]),
        isDeviceCarriedByNativeSession: () => true,
        takesCarriedNativeNotes: () => false,
        sendNativeLiveMidiChannel: send,
        releaseNativeLiveHolds: vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined),
        ...overrides,
    };
}

/** Wait until every send the forward started has settled and the forward has seen its answer. */
async function settle_sends(send: ReturnType<typeof vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>>) {
    await Promise.allSettled(send.mock.results.map((result) => result.value as SendResult));
    await Promise.resolve();
}

describe('forwardLiveChannelMessageToHostedSink', () => {
    beforeEach(() => {
        target_track_id.value = 'track-1';
        logger_warn.mockClear();
    });

    it('reports a forward the engine did not accept, naming the message', async () => {
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);

        forwardLiveChannelMessageToHostedSink(make_dependencies(send), { channel: 3, message: MOD_WHEEL });
        await settle_sends(send);

        expect(logger_warn).toHaveBeenCalledTimes(1);
        expect(logger_warn.mock.calls[0]?.[0]).toMatch(/^\[MIDI\] /);
        expect(logger_warn.mock.calls[0]?.slice(1)).toEqual([
            { trackId: 'track-1', deviceId: 'plugin-1', channel: 3, message: MOD_WHEEL },
        ]);
    });

    it('reports a forward whose send failed, naming the message and the error', async () => {
        const failure = new Error('bridge closed');
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => {
            throw failure;
        });

        forwardLiveChannelMessageToHostedSink(make_dependencies(send), { channel: 3, message: MOD_WHEEL });
        await settle_sends(send);

        expect(logger_warn).toHaveBeenCalledTimes(1);
        expect(logger_warn.mock.calls[0]?.[0]).toMatch(/^\[MIDI\] /);
        expect(logger_warn.mock.calls[0]?.slice(1)).toEqual([
            { trackId: 'track-1', deviceId: 'plugin-1', channel: 3, message: MOD_WHEEL },
            failure,
        ]);
    });

    it('reports nothing when the engine accepts the forward', async () => {
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);

        forwardLiveChannelMessageToHostedSink(make_dependencies(send), { channel: 3, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send).toHaveBeenCalledTimes(1);
        expect(logger_warn).not.toHaveBeenCalled();
    });

    describe('when the engine refuses or fails to take a forward', () => {
        it('hands a refused pedal lift to the send with the sustain it lets go, and releases nothing itself', async () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);
            const lift = { kind: 'control-change', controller: 64, value: 0 } as const;

            forwardLiveChannelMessageToHostedSink(make_dependencies(send, { releaseNativeLiveHolds: release }), {
                channel: 4,
                message: lift,
            });
            await settle_sends(send);

            expect(send.mock.calls).toEqual([
                [
                    {
                        trackId: 'track-1',
                        deviceId: 'plugin-1',
                        channel: 4,
                        message: lift,
                        letsGo: { holds: ['sustain'] },
                    },
                ],
            ]);
            expect(release).not.toHaveBeenCalled();
        });

        it('hands a centred bend whose send threw to the send with the wheel it lets go, and releases nothing itself', async () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => {
                throw new Error('bridge closed');
            });

            forwardLiveChannelMessageToHostedSink(make_dependencies(send, { releaseNativeLiveHolds: release }), {
                channel: 2,
                message: { kind: 'pitch-bend', value: 8192 },
            });
            await settle_sends(send);

            expect(send.mock.calls[0]?.[0].letsGo).toEqual({ holds: ['wheel'] });
            expect(release).not.toHaveBeenCalled();
        });

        it('sends a refused lift once and never forwards again, so the release cannot loop', async () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);

            forwardLiveChannelMessageToHostedSink(make_dependencies(send, { releaseNativeLiveHolds: release }), {
                channel: 4,
                message: { kind: 'control-change', controller: 64, value: 0 },
            });
            await settle_sends(send);

            expect(send).toHaveBeenCalledTimes(1);
            expect(release).not.toHaveBeenCalled();
            expect(logger_warn).toHaveBeenCalledTimes(1);
        });

        it('names every hold for the Reset All Controllers a refused send carries', async () => {
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);

            forwardLiveChannelMessageToHostedSink(make_dependencies(send), {
                channel: 7,
                message: { kind: 'control-change', controller: 121, value: 0 },
            });
            await settle_sends(send);

            expect(send.mock.calls[0]?.[0].letsGo).toEqual({});
        });

        it('names nothing let go for a refused pedal press', async () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);

            forwardLiveChannelMessageToHostedSink(make_dependencies(send, { releaseNativeLiveHolds: release }), {
                channel: 0,
                message: SUSTAIN_PRESS,
            });
            await settle_sends(send);

            expect(send.mock.calls[0]?.[0]).not.toHaveProperty('letsGo');
            expect(release).not.toHaveBeenCalled();
        });
    });

    // Nothing is remembered of a refused forward: the next message goes out
    // alone, with no lift or resend of the refused press ahead of it.
    it('keeps nothing of a refused press, so the next forward sends only its own message', async () => {
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => false);
        const deps = make_dependencies(send);

        forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: SUSTAIN_PRESS });
        await settle_sends(send);
        send.mockClear();
        send.mockImplementation(async () => true);

        forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'plugin-1', channel: 0, message: MOD_WHEEL }],
        ]);
        expect(logger_warn).toHaveBeenCalledTimes(1);
    });

    // A pad child's notes sound on its parent, so the forward names the parent's track.
    it('sends the message from a pad child to the hosted instrument on its parent track', async () => {
        target_track_id.value = 'pad-child';
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);
        const deps = make_dependencies(send, {
            getTrackStoreState: () =>
                tracks_state([
                    { id: 'pad-parent', devices: [{ id: 'toaster-1', type: 'toaster' }, HOSTED_PLUGIN] },
                    { id: 'pad-child', parentId: 'pad-parent', devices: [] },
                ]),
        });

        forwardLiveChannelMessageToHostedSink(deps, { channel: 2, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send.mock.calls).toEqual([
            [{ trackId: 'pad-parent', deviceId: 'plugin-1', channel: 2, message: MOD_WHEEL }],
        ]);
    });

    it('sends nothing with no target track', async () => {
        target_track_id.value = '';
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);

        forwardLiveChannelMessageToHostedSink(make_dependencies(send), { channel: 0, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send).not.toHaveBeenCalled();
        expect(logger_warn).not.toHaveBeenCalled();
    });

    it('sends nothing, and does not throw, when the target track is not in the track store', async () => {
        target_track_id.value = 'removed-track';
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);

        expect(() =>
            forwardLiveChannelMessageToHostedSink(make_dependencies(send), { channel: 0, message: MOD_WHEEL })
        ).not.toThrow();
        await settle_sends(send);

        expect(send).not.toHaveBeenCalled();
        expect(logger_warn).not.toHaveBeenCalled();
    });

    it('sends nothing to a built-in instrument sink', async () => {
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);
        const deps = make_dependencies(send, {
            getTrackStoreState: () => track_state([{ id: 'fermenter-1', type: 'fermenter' }]),
            takesCarriedNativeNotes: () => true,
        });

        forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send).not.toHaveBeenCalled();
    });

    it('sends nothing when the track holds a MIDI transform device', async () => {
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);
        const deps = make_dependencies(send, {
            getTrackStoreState: () => track_state([{ id: 'yeast-1', type: 'yeast' }, HOSTED_PLUGIN]),
        });

        forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: MOD_WHEEL });
        await settle_sends(send);

        expect(send).not.toHaveBeenCalled();
    });

    describe('while a native Stop has parked the session (#7685)', () => {
        function parked(release: ForwardDependencies['releaseNativeLiveHolds']) {
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);
            const deps = make_dependencies(send, {
                isDeviceCarriedByNativeSession: () => false,
                releaseNativeLiveHolds: release,
            });
            return { send, deps };
        }

        it('asks the engine to release the pedal a lift names, on the lift channel, and sends nothing', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const { send, deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 4,
                message: { kind: 'control-change', controller: 64, value: 0 },
            });

            expect(release.mock.calls).toEqual([[{ channel: 4, holds: ['sustain'] }]]);
            expect(send).not.toHaveBeenCalled();
        });

        it('releases the sostenuto and soft pedals by their own names', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const { deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 1,
                message: { kind: 'control-change', controller: 66, value: 0 },
            });
            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 1,
                message: { kind: 'control-change', controller: 67, value: 63 },
            });

            expect(release.mock.calls).toEqual([
                [{ channel: 1, holds: ['sostenuto'] }],
                [{ channel: 1, holds: ['soft'] }],
            ]);
        });

        it('releases every hold on the channel for Reset All Controllers', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const { deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 7,
                message: { kind: 'control-change', controller: 121, value: 0 },
            });

            expect(release.mock.calls).toEqual([[{ channel: 7 }]]);
        });

        it('releases the wheel for a bend back at centre and not for an off-centre bend', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const { deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, { channel: 2, message: { kind: 'pitch-bend', value: 9000 } });
            expect(release).not.toHaveBeenCalled();

            forwardLiveChannelMessageToHostedSink(deps, { channel: 2, message: { kind: 'pitch-bend', value: 8192 } });
            expect(release.mock.calls).toEqual([[{ channel: 2, holds: ['wheel'] }]]);
        });

        it('keeps a pedal press, a partial sustain, another controller and pressure dropped', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const { send, deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: SUSTAIN_PRESS });
            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 0,
                message: { kind: 'control-change', controller: 64, value: 40 },
            });
            forwardLiveChannelMessageToHostedSink(deps, { channel: 0, message: MOD_WHEEL });
            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 0,
                message: { kind: 'channel-pressure', value: 0 },
            });

            expect(release).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        });

        it('releases nothing when the track has no hosted sink at all', () => {
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
            const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);
            const deps = make_dependencies(send, {
                getTrackStoreState: () => track_state([{ id: 'fermenter-1', type: 'fermenter' }]),
                isDeviceCarriedByNativeSession: () => false,
                takesCarriedNativeNotes: () => true,
                releaseNativeLiveHolds: release,
            });

            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 0,
                message: { kind: 'control-change', controller: 64, value: 0 },
            });

            expect(release).not.toHaveBeenCalled();
        });

        it('reports a release the session could not carry through the log and does not throw', async () => {
            const failure = new Error('bridge closed');
            const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => {
                throw failure;
            });
            const { deps } = parked(release);

            forwardLiveChannelMessageToHostedSink(deps, {
                channel: 4,
                message: { kind: 'control-change', controller: 64, value: 0 },
            });
            await Promise.resolve();
            await Promise.resolve();

            expect(logger_warn).toHaveBeenCalledTimes(1);
            expect(logger_warn.mock.calls[0]?.[0]).toMatch(/^\[MIDI\] /);
        });
    });

    it('does not release anything for a lift the carried instrument takes itself', async () => {
        const release = vi.fn<ForwardDependencies['releaseNativeLiveHolds']>(async () => undefined);
        const send = vi.fn<ForwardDependencies['sendNativeLiveMidiChannel']>(async () => true);

        forwardLiveChannelMessageToHostedSink(make_dependencies(send, { releaseNativeLiveHolds: release }), {
            channel: 0,
            message: { kind: 'control-change', controller: 64, value: 0 },
        });
        await settle_sends(send);

        expect(send).toHaveBeenCalledTimes(1);
        expect(release).not.toHaveBeenCalled();
    });
});
