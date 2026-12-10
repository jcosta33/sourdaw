/**
 * A pedal the player holds, or a wheel the player bends, on a hosted instrument
 * is theirs only while input reaches that instrument (#7685). Each way input
 * stops reaching it — a target switch, an input reset, an unplug, a teardown —
 * must send the lift or recentre the player can no longer send. Reset All
 * Controllers lifts a channel's pedals and centres its wheel on the instrument,
 * so nothing is left to release; All Notes Off leaves them where they are.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { PITCH_BEND_CENTER } from '#/utils/midiData';

import type { Device, Track } from '#/modules/Arrangement/stores';
import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import type { WebMidiInputMessage } from '../../../models/WebMidiTypes';
import type { LiveChannelForwardDependencies } from '../forwardLiveChannelMessageToHostedSink';

type LiveChannelSend = Parameters<typeof sendNativeLiveMidiChannel>[0];

const send_native_live_midi_channel = vi.hoisted(() =>
    vi.fn<(input: LiveChannelSend) => Promise<boolean>>(async () => true)
);
/** What an input use case hands the repository lifecycle. */
type LifecycleCallbacks = { onMidiMessage: (event: WebMidiInputMessage) => void; onInputReset: () => void };

const initialize_web_midi = vi.hoisted(() => vi.fn<(input: LifecycleCallbacks) => Promise<boolean>>(async () => true));
const choose_midi_input = vi.hoisted(() => vi.fn<(input: LifecycleCallbacks & { deviceId: string }) => void>());

vi.mock('../../../repositories/webMidi/lifecycle/initWebMidi', () => ({
    initWebMidi: initialize_web_midi,
}));

vi.mock('../../../repositories/webMidi/lifecycle/selectMidiInput', () => ({
    selectMidiInput: choose_midi_input,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        sendNativeLiveMidiChannel: send_native_live_midi_channel,
        // The production dependencies resolve the hosted sink as the spec's own do.
        isDeviceCarriedByNativeSession: vi.fn(() => true),
        takesCarriedNativeNotes: vi.fn(() => false),
        sendNativeLiveMidiNote: vi.fn(async () => true),
        sendNativeLiveMidiControl: vi.fn(async () => true),
    };
});

const { isDeviceCarriedByNativeSession } = await import('#/modules/AudioEngine/useCases');
const { nativeCarriedChainStore, nativeGraphAcceptanceStore } = await import('#/modules/AudioEngine/stores');
const { forwardLiveChannelMessageToHostedSink } = await import('../forwardLiveChannelMessageToHostedSink');
const { setWebMidiEventBus } = await import('../../../repositories/webMidi/webMidiEventBus');
const { initWebMidi } = await import('../initWebMidi');
const { disposeWebMidiSubscriptions } = await import('../disposeWebMidiSubscriptions');
const { selectMidiInput } = await import('../selectMidiInput');
const { subscribeToHostedSinkMoves } = await import('../subscribeToHostedSinkMoves');
const { setMidiInputTrack } = await import('../setMidiInputTrack');
const { destroyWebMidi } = await import('../destroyWebMidi');
const { forwardedLiveHoldState } = await import('../../../repositories/webMidi/forwardedLiveHoldState');
const { owedForwardedLiveReleaseState } = await import('../../../repositories/webMidi/owedForwardedLiveReleaseState');
const { resetInputDeviceControllerState } =
    await import('../../../repositories/webMidi/resetInputDeviceControllerState');
const { detachActiveInput } = await import('../../../repositories/webMidi/lifecycle/detachActiveInput');
const { setActiveInput } = await import('../../../repositories/webMidi/setActiveInput');
const { setTargetTrackId } = await import('../../../repositories/webMidi/setTargetTrackId');

function hostedDevice(id: string, externalInstanceId: string): Device {
    return { id, name: id, type: 'external-plugin', bypassed: false, parameterValues: {}, externalInstanceId };
}

/** Field-identical replica of Arrangement's TrackDummy fixture: specs keep their own copy of a foreign `__tests__` helper. */
function instrumentTrack(devices: Device[]): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices,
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
    };
}

let trackDevices: Device[] = [hostedDevice('plugin-1', 'i-1')];

const deps: LiveChannelForwardDependencies = {
    getTrackStoreState: () => ({ tracks: [instrumentTrack(trackDevices)], selectedTrackId: 'track-1' }),
    isDeviceCarriedByNativeSession: () => true,
    takesCarriedNativeNotes: () => false,
    sendNativeLiveMidiChannel: send_native_live_midi_channel,
};

class FakeMidiInput extends EventTarget implements MIDIInput {
    readonly id = 'input-1';
    readonly manufacturer = null;
    readonly name = null;
    readonly type = 'input';
    readonly version = null;
    readonly state = 'connected';
    readonly connection = 'open';
    onmidimessage: MIDIInput['onmidimessage'] = null;
    onstatechange: MIDIInput['onstatechange'] = null;
    open(): Promise<MIDIInput> {
        return Promise.resolve(this);
    }
    close(): Promise<MIDIInput> {
        return Promise.resolve(this);
    }
}

const pedal = (controller: number, value: number, channel = 0) =>
    forwardLiveChannelMessageToHostedSink(deps, {
        channel,
        message: { kind: 'control-change', controller, value },
    });

const lift = (controller: number, channel = 0, deviceId = 'plugin-1'): LiveChannelSend => ({
    trackId: 'track-1',
    deviceId,
    channel,
    message: { kind: 'control-change', controller, value: 0 },
});

const bend = (value: number, channel = 0) =>
    forwardLiveChannelMessageToHostedSink(deps, { channel, message: { kind: 'pitch-bend', value } });

const recentre = (channel = 0, deviceId = 'plugin-1'): LiveChannelSend => ({
    trackId: 'track-1',
    deviceId,
    channel,
    message: { kind: 'pitch-bend', value: PITCH_BEND_CENTER },
});

/** The answer to an input reset that the production `initWebMidi` hands the repository lifecycle. */
function inputResetFromInit(): () => void {
    setWebMidiEventBus({ emit: async () => {}, on: () => () => {} });
    void initWebMidi();
    const handed = initialize_web_midi.mock.lastCall?.[0];
    if (!handed) {
        throw new Error('initWebMidi never initialized the repository lifecycle');
    }
    return handed.onInputReset;
}

/** What the trigger itself sent, apart from the presses forwarded before it. */
function sentBy(trigger: () => void) {
    send_native_live_midi_channel.mockClear();
    trigger();
    return send_native_live_midi_channel.mock.calls.map(([sent]) => sent);
}

describe('releasing the pedals and wheels the player holds on a hosted instrument (#7685)', () => {
    beforeEach(() => {
        forwardedLiveHoldState.clear();
        owedForwardedLiveReleaseState.owed.clear();
        owedForwardedLiveReleaseState.retrying.clear();
        send_native_live_midi_channel.mockClear();
        setActiveInput(null);
        setTargetTrackId('track-1');
        trackDevices = [hostedDevice('plugin-1', 'i-1')];
    });

    afterEach(() => {
        disposeWebMidiSubscriptions();
    });

    it('lifts the pedal on the old device when the target track switches', () => {
        pedal(64, 127);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
    });

    it('lifts the pedal when the input device is reset', () => {
        const onInputReset = inputResetFromInit();
        pedal(64, 127);

        expect(sentBy(() => resetInputDeviceControllerState(onInputReset))).toEqual([lift(64)]);
    });

    it('lifts the pedal when the active input is unplugged', () => {
        const onInputReset = inputResetFromInit();
        pedal(64, 127);
        setActiveInput(new FakeMidiInput());

        expect(sentBy(() => detachActiveInput(onInputReset))).toEqual([lift(64)]);
    });

    it('lifts the pedal and recentres the wheel when the input is torn down', () => {
        pedal(64, 127);
        bend(12000);

        expect(sentBy(destroyWebMidi)).toEqual([lift(64), recentre()]);
    });

    it('lifts the pedal when a newly selected input resets the old one', () => {
        selectMidiInput('input-2');
        const handed = choose_midi_input.mock.lastCall?.[0];
        if (!handed) {
            throw new Error('selectMidiInput never reached the repository lifecycle');
        }
        pedal(64, 127);

        expect(sentBy(() => resetInputDeviceControllerState(handed.onInputReset))).toEqual([lift(64)]);
    });

    it('lifts each pedal and channel it holds, once, and not the one the player already lifted', () => {
        pedal(64, 127, 0);
        pedal(66, 127, 0);
        pedal(64, 127, 3);
        pedal(67, 127, 0);
        pedal(67, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 0), lift(66, 0), lift(64, 3)]);

        setTargetTrackId('track-1');

        expect(sentBy(() => setMidiInputTrack('track-3'))).toEqual([]);
    });

    it('sends nothing when the target does not change', () => {
        pedal(64, 127);

        expect(sentBy(() => setMidiInputTrack('track-1'))).toEqual([]);
    });

    it('forgets the channel’s pedals on Reset All Controllers, which lifts them on the instrument', () => {
        pedal(64, 127, 0);
        pedal(64, 127, 1);

        pedal(121, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 1)]);
    });

    it('still releases the channel’s pedals after All Notes Off, which leaves them down on the instrument', () => {
        pedal(64, 127, 0);
        pedal(64, 127, 1);

        pedal(123, 0, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 0), lift(64, 1)]);
    });

    describe('when the track’s hosted sink moves, with no further input', () => {
        let notifyTracks: () => void = () => {};

        beforeEach(() => {
            const subscribe = vi.spyOn(trackStore, 'subscribe').mockImplementation((callback) => {
                notifyTracks = () => callback(deps.getTrackStoreState());
                return () => {};
            });
            subscribeToHostedSinkMoves._factory(deps)();
            subscribe.mockRestore();
        });

        it.each([
            [
                'an instrument is inserted ahead of it',
                (): Device[] => [hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')],
            ],
            ['the sink is removed', (): Device[] => []],
            [
                'a MIDI transform device takes the notes',
                (): Device[] => [
                    { id: 'yeast-1', name: 'yeast-1', type: 'yeast', bypassed: false, parameterValues: {} },
                    hostedDevice('plugin-1', 'i-1'),
                ],
            ],
        ])('lifts the pedal and recentres the wheel on the old sink when %s', (_change, devices) => {
            pedal(64, 127);
            bend(12000);
            trackDevices = devices();

            expect(sentBy(notifyTracks)).toEqual([lift(64), recentre()]);
            expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([]);
        });

        it('sends nothing while the sink stays where it is', () => {
            pedal(64, 127);
            trackDevices = [hostedDevice('plugin-1', 'i-1'), hostedDevice('plugin-2', 'i-2')];

            expect(sentBy(notifyTracks)).toEqual([]);
        });
    });

    it('lifts a pedal a sink move strands through the subscription the production initWebMidi makes, until the subscriptions are disposed', () => {
        const setTrackDevices = (devices: Device[]) =>
            trackStore.set({ tracks: [instrumentTrack(devices)], selectedTrackId: 'track-1', ghostClips: [] });
        const holdThePedalOnPlugin1 = () => {
            setTrackDevices([hostedDevice('plugin-1', 'i-1')]);
            pedal(64, 127);
        };
        const insertPlugin0Ahead = () =>
            setTrackDevices([hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')]);
        try {
            disposeWebMidiSubscriptions();
            setWebMidiEventBus({ emit: async () => {}, on: () => () => {} });
            void initWebMidi();
            holdThePedalOnPlugin1();

            expect(sentBy(insertPlugin0Ahead)).toEqual([lift(64)]);

            disposeWebMidiSubscriptions();
            holdThePedalOnPlugin1();

            expect(sentBy(insertPlugin0Ahead)).toEqual([]);
        } finally {
            disposeWebMidiSubscriptions();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        }
    });

    it('lifts a pedal on the old sink only once the session carries the instrument inserted ahead of it, which it records after the track store changes', () => {
        const carried = new Set(['plugin-1']);
        vi.mocked(isDeviceCarriedByNativeSession).mockImplementation((_trackId, deviceId) => carried.has(deviceId));
        const setTrackDevices = (devices: Device[]) =>
            trackStore.set({ tracks: [instrumentTrack(devices)], selectedTrackId: 'track-1', ghostClips: [] });
        const recordCarriedChains = () =>
            nativeCarriedChainStore.update((state) => ({ revision: (state?.revision ?? 0) + 1 }));
        try {
            disposeWebMidiSubscriptions();
            setWebMidiEventBus({ emit: async () => {}, on: () => () => {} });
            void initWebMidi();
            setTrackDevices([hostedDevice('plugin-1', 'i-1')]);
            pedal(64, 127);

            expect(
                sentBy(() => setTrackDevices([hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')])),
                'the live notes still go to plugin-1 until the session carries plugin-0'
            ).toEqual([]);

            carried.add('plugin-0');

            expect(sentBy(recordCarriedChains)).toEqual([lift(64)]);
            expect(sentBy(recordCarriedChains)).toEqual([]);
        } finally {
            vi.mocked(isDeviceCarriedByNativeSession).mockImplementation(() => true);
            disposeWebMidiSubscriptions();
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        }
    });

    it('lifts the pedals held on the old sink when the track’s hosted sink moves to another device', () => {
        pedal(64, 127);
        trackDevices = [hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')];

        const sent = sentBy(() => pedal(1, 40));

        expect(sent).toEqual([
            lift(64, 0, 'plugin-1'),
            {
                trackId: 'track-1',
                deviceId: 'plugin-0',
                channel: 0,
                message: { kind: 'control-change', controller: 1, value: 40 },
            },
        ]);
        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([]);
    });

    it('lifts the pedals held on the old sink when the track no longer resolves a hosted sink', () => {
        pedal(64, 127);
        trackDevices = [];

        expect(sentBy(() => pedal(1, 40))).toEqual([lift(64)]);
        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([]);
    });

    it('holds a sustain at any value above zero and a switch pedal from 64, and lifts nothing below', () => {
        pedal(64, 1, 0);
        pedal(66, 63, 0);
        pedal(67, 64, 0);
        pedal(66, 64, 1);
        pedal(66, 63, 1);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64, 0), lift(67, 0)]);
    });

    it('recentres the bent wheel on the old device when the target track switches', () => {
        bend(12000);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([recentre()]);
    });

    it('recentres the bent wheel when the input device is reset', () => {
        const onInputReset = inputResetFromInit();
        bend(3000, 2);

        expect(sentBy(() => resetInputDeviceControllerState(onInputReset))).toEqual([recentre(2)]);
    });

    it('recentres the wheel bent on the old sink when the track’s hosted sink moves to another device', () => {
        bend(12000);
        trackDevices = [hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')];

        expect(sentBy(() => bend(9000))).toEqual([
            recentre(0, 'plugin-1'),
            { trackId: 'track-1', deviceId: 'plugin-0', channel: 0, message: { kind: 'pitch-bend', value: 9000 } },
        ]);
        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([recentre(0, 'plugin-0')]);
    });

    it('sends nothing for a wheel the player returned to centre or Reset All Controllers centred', () => {
        bend(12000, 0);
        bend(PITCH_BEND_CENTER, 0);
        bend(3000, 1);
        pedal(121, 0, 1);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([]);
    });

    it('lifts the pedal a pad child held on its parent’s hosted sink when that sink moves', () => {
        const toaster: Device = {
            id: 'toaster-1',
            name: 'toaster-1',
            type: 'toaster',
            bypassed: false,
            parameterValues: {},
        };
        let parentDevices: Device[] = [toaster, hostedDevice('plugin-1', 'i-1')];
        const padDeps: LiveChannelForwardDependencies = {
            ...deps,
            getTrackStoreState: () => ({
                tracks: [instrumentTrack(parentDevices), { ...instrumentTrack([]), id: 'pad-1', parentId: 'track-1' }],
                selectedTrackId: 'pad-1',
            }),
        };
        const padPedal = (controller: number, value: number) =>
            forwardLiveChannelMessageToHostedSink(padDeps, {
                channel: 0,
                message: { kind: 'control-change', controller, value },
            });
        setTargetTrackId('pad-1');
        padPedal(64, 127);
        parentDevices = [toaster, hostedDevice('plugin-0', 'i-0'), hostedDevice('plugin-1', 'i-1')];

        expect(sentBy(() => padPedal(1, 40))).toEqual([
            lift(64, 0, 'plugin-1'),
            {
                trackId: 'track-1',
                deviceId: 'plugin-0',
                channel: 0,
                message: { kind: 'control-change', controller: 1, value: 40 },
            },
        ]);
    });

    it('still recentres the wheel after All Notes Off, which leaves it bent on the instrument', () => {
        bend(3000);
        pedal(123, 0);

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([recentre()]);
    });

    it('holds nothing for a press or a bend the engine refused, so a target switch releases nothing', async () => {
        send_native_live_midi_channel.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
        pedal(64, 127);
        bend(3000);
        await settledSends();

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([]);
    });

    it('keeps the hold a later press recorded when an earlier press on the same pedal is refused', async () => {
        const refusal = Promise.withResolvers<boolean>();
        send_native_live_midi_channel.mockReturnValueOnce(refusal.promise);
        pedal(64, 127);
        pedal(64, 127);
        refusal.resolve(false);
        await settledSends();

        expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
    });

    it('reports a release the engine refuses rather than dropping it unseen', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        pedal(64, 127);
        await settledSends();
        send_native_live_midi_channel.mockResolvedValueOnce(false);

        setMidiInputTrack('track-2');
        await settledSends();

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[MIDI]'), lift(64));
        warn.mockRestore();
    });

    it('reports a release whose send fails', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const failure = new Error('apply_graph_commands answered an unknown outcome');
        bend(3000);
        await settledSends();
        send_native_live_midi_channel.mockRejectedValueOnce(failure);

        setMidiInputTrack('track-2');
        await settledSends();

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[MIDI]'), recentre(), failure);
        warn.mockRestore();
    });

    describe('when the engine refuses the player’s own release, which leaves the instrument holding', () => {
        let warn: ReturnType<typeof vi.spyOn<typeof logger, 'warn'>>;

        beforeEach(() => {
            warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        });

        afterEach(() => {
            warn.mockRestore();
        });

        /** Forward `release` and have the engine refuse it, once every earlier send is answered. */
        async function refused(release: () => void): Promise<void> {
            await settledSends();
            send_native_live_midi_channel.mockResolvedValueOnce(false);
            release();
            await settledSends();
        }

        it('keeps the pedal held, so a target switch sends the lift', async () => {
            pedal(64, 127);
            await refused(() => pedal(64, 0));

            expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
        });

        it('keeps the wheel bent, so a target switch recentres it', async () => {
            bend(3000);
            await refused(() => bend(PITCH_BEND_CENTER));

            expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([recentre()]);
        });

        it('keeps the channel’s pedals and wheel held through a refused Reset All Controllers', async () => {
            pedal(64, 127);
            pedal(66, 127);
            bend(3000);
            pedal(64, 127, 1);
            await refused(() => pedal(121, 0));

            const sent = sentBy(() => setMidiInputTrack('track-2'));
            expect(sent).toHaveLength(4);
            expect(sent).toEqual(expect.arrayContaining([lift(64), lift(66), recentre(), lift(64, 1)]));
        });

        it('keeps the pedal held when the send of the player’s lift fails, so a target switch sends the lift, and reports the failure', async () => {
            const failure = new Error('apply_graph_commands answered an unknown outcome');
            pedal(64, 127);
            await settledSends();
            send_native_live_midi_channel.mockRejectedValueOnce(failure);
            pedal(64, 0);
            await settledSends();

            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[MIDI]'), lift(64), failure);
            expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
        });

        it('keeps the pedal held when a further press of it is refused', async () => {
            pedal(64, 127);
            await refused(() => pedal(64, 100));

            expect(sentBy(() => setMidiInputTrack('track-2'))).toEqual([lift(64)]);
        });

        it('reports a forward the engine refuses, a plain controller included', async () => {
            await refused(() => pedal(1, 40));

            expect(warn).toHaveBeenCalledWith(expect.stringContaining('[MIDI]'), {
                trackId: 'track-1',
                deviceId: 'plugin-1',
                channel: 0,
                message: { kind: 'control-change', controller: 1, value: 40 },
            });
        });
    });

    describe('owing a release the engine has not taken until it does', () => {
        let warn: ReturnType<typeof vi.spyOn<typeof logger, 'warn'>>;

        beforeEach(() => {
            warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        });

        afterEach(() => {
            warn.mockRestore();
        });

        /** What `trigger` sent, without forgetting the answers still pending. */
        function sentDuring(trigger: () => void): LiveChannelSend[] {
            const before = send_native_live_midi_channel.mock.calls.length;
            trigger();
            return send_native_live_midi_channel.mock.calls.slice(before).map(([sent]) => sent);
        }

        /** A graph batch from another source that the engine accepted. */
        function acceptUnrelatedBatch(): void {
            nativeGraphAcceptanceStore.update((state) => ({ revision: (state?.revision ?? 0) + 1 }));
        }

        /** Hold the sustain, then switch away while the engine refuses its lift. */
        async function oweSustainLiftOnSwitch(): Promise<void> {
            pedal(64, 127);
            await settledSends();
            send_native_live_midi_channel.mockResolvedValueOnce(false);
            setMidiInputTrack('track-2');
            await settledSends();
        }

        it('owes the lift a target switch could not see while the player’s own lift was unanswered, and settles it once taken', async () => {
            pedal(64, 127);
            await settledSends();
            const answer = Promise.withResolvers<boolean>();
            send_native_live_midi_channel.mockReturnValueOnce(answer.promise);
            pedal(64, 0);

            expect(
                sentDuring(() => setMidiInputTrack('track-2')),
                'the switch finds nothing held'
            ).toEqual([]);
            answer.resolve(false);
            await settledSends();

            expect(
                sentDuring(() => pedal(1, 40)),
                'the next message sends the owed lift first'
            ).toEqual([lift(64)]);
            await settledSends();
            expect([...forwardedLiveHoldState.values()]).toEqual([]);
            expect([...owedForwardedLiveReleaseState.owed.values()]).toEqual([]);
        });

        it('owes the lift whose send failed after a target switch could not see it, and sends it with the next message', async () => {
            pedal(64, 127);
            await settledSends();
            const answer = Promise.withResolvers<boolean>();
            send_native_live_midi_channel.mockReturnValueOnce(answer.promise);
            pedal(64, 0);

            expect(
                sentDuring(() => setMidiInputTrack('track-2')),
                'the switch finds nothing held'
            ).toEqual([]);
            answer.reject(new Error('apply_graph_commands answered an unknown outcome'));
            await settledSends();

            expect(
                sentDuring(() => pedal(1, 40)),
                'the next message sends the owed lift first'
            ).toEqual([lift(64)]);
        });

        it('sends a release refused on a target switch again once the engine accepts an unrelated batch', async () => {
            subscribeToHostedSinkMoves._factory(deps)();
            await oweSustainLiftOnSwitch();

            expect(sentDuring(acceptUnrelatedBatch)).toEqual([lift(64)]);
            await settledSends();
            expect([...owedForwardedLiveReleaseState.owed.values()]).toEqual([]);
        });

        it('keeps a release the engine refuses again owed, and reports it only once', async () => {
            subscribeToHostedSinkMoves._factory(deps)();
            await oweSustainLiftOnSwitch();
            send_native_live_midi_channel.mockResolvedValueOnce(false);

            expect(sentDuring(acceptUnrelatedBatch)).toEqual([lift(64)]);
            await settledSends();

            expect(owedForwardedLiveReleaseState.owed.size).toBe(1);
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it('forgets an owed lift once the player presses the same pedal on that instrument again', async () => {
            subscribeToHostedSinkMoves._factory(deps)();
            await oweSustainLiftOnSwitch();
            send_native_live_midi_channel.mockResolvedValueOnce(false);
            setMidiInputTrack('track-1');
            await settledSends();
            send_native_live_midi_channel.mockResolvedValueOnce(false);
            pedal(64, 127);
            await settledSends();

            expect(owedForwardedLiveReleaseState.owed.size).toBe(0);
            expect(sentDuring(acceptUnrelatedBatch), 'no lift under the pedal the player now holds').toEqual([]);
        });
    });
});

/** Every answer the sends so far were given, once the input has read them. */
async function settledSends(): Promise<void> {
    await Promise.allSettled(send_native_live_midi_channel.mock.results.map(({ value }) => value));
}
