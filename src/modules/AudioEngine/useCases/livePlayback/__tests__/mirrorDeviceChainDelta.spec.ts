/**
 * What a device-chain change does to a rolling native session.
 *
 * The double is the session's own backend handle, because that is the seam this
 * use case actually addresses: it reads the session state and sends one batch.
 * Standing up the transport probe and the topology producer would prove the
 * start sequence again.
 *
 * The indices are the point of most of these cases. A device the mapper omitted
 * is absent from the chain the engine reports, so every index counted against
 * the project chain is wrong the moment one device degrades — and wrong by a
 * slot means the compressor lands ahead of the EQ rather than behind it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCompoundModulationRestore } from '#/app/registerCompoundModulationRestore';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore, type Device, type DeviceStateChunk, type Track } from '#/modules/Arrangement/stores';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { stoppedEngineTransportPosition } from '../../../models/EngineTransportPosition';
import { noteLiveMidiControl } from '../../../services/liveMidiControlLatch';
import { updateDeviceParam } from '../../deviceControls/updateDeviceParam';
import { updateDeviceParameters } from '../../deviceControls/updateDeviceParameters';
import { readAudioEngine } from '../../engineAccess/readAudioEngine';
import { resetAudioGraph } from '../../engineAccess/resetAudioGraph';
import { mirrorDeviceChainDelta } from '../mirrorDeviceChainDelta';
import { nativeEnginePlayheadFeed } from '../nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter, type LiveAutomationWriterPass } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSessionSplice } from '../nativeLiveGraphSessionSplice';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter, type LiveMidiWriterPass } from '../nativeLiveMidiWriterState';
import { rearmNativeLiveAutomationWriterInPlace } from '../rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from '../rearmNativeLiveMidiWriterInPlace';
import { recordNativeChainReleases } from '../recordNativeChainReleases';
import { recordNativeChains } from '../recordNativeChains';
import { stopNativeLiveGraphSession } from '../stopNativeLiveGraphSession';

registerDeviceEnginePorts();

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    markExternalPluginEngineAttached: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: (message: string, level: string) => mocks.notifyUser(message, level),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return { ...actual, markExternalPluginEngineAttached: mocks.markExternalPluginEngineAttached };
});
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: vi.fn(),
}));
vi.mock('../rearmNativeLiveMidiWriterInPlace', () => ({
    rearmNativeLiveMidiWriterInPlace: vi.fn(),
}));

const APPLIED: AudioGraphApplyResult = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

const apply = vi.fn<(batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult>>();

function createBackend(): AudioGraphBackend {
    return {
        backendId: 'spec-double',
        apply: (batch) => apply(batch),
        dispose: () => undefined,
    };
}

function device(id: string, overrides?: Partial<Device>): Device {
    return { id, name: id, type: 'knead', bypassed: false, parameterValues: {}, ...overrides };
}

function track(devices: readonly Device[]): Track {
    return { id: 'audio-1', name: 'Lead', devices: [...devices] } as unknown as Track;
}

/** The commands the one batch this mirror sent carried. */
function sentCommands(): readonly AudioGraphCommand[] {
    expect(apply).toHaveBeenCalledTimes(1);
    return apply.mock.calls[0]?.[0].commands ?? [];
}

/**
 * A pass in flight that writes one parameter of `deviceId`, which is what makes
 * removing that device something the pass has to be told about.
 */
function passWritesParameterOf(deviceId: string): void {
    nativeLiveAutomationWriter.pass = {
        targets: [
            {
                target: { kind: 'device-parameter', trackId: 'audio-1', deviceId, parameterId: '7' },
                writes: [],
                cursor: 0,
                queued: [],
            },
        ],
    } as unknown as LiveAutomationWriterPass;
}

/** A note pass in flight whose one target is the hosted sink `deviceId` on the mirrored track. */
function midiPassTargeting(deviceId: string): LiveMidiWriterPass {
    return {
        stripTracks: [],
        carriedStripIds: new Set(['audio-1']),
        sampleRate: 48_000,
        probabilitySeed: 0,
        entrySeconds: 0,
        looping: false,
        loopRegion: null,
        lastClearedBeforeSeconds: 0,
        refusalReported: false,
        targets: [
            {
                target: { trackId: 'audio-1', deviceId },
                deviceName: deviceId,
                trackName: 'Lead',
                events: [],
                cursor: 0,
                held: 0,
                saturationReported: false,
            },
        ],
    };
}

const CC_SUSTAIN_PEDAL = 64;
const CC_RESET_ALL_CONTROLLERS = 121;

/**
 * Every address a case here presses a pedal on.
 *
 * The third one deliberately repeats the second track with the *same* device
 * id as the first: a latch is keyed by (track, device), so an address filter
 * that compared device ids alone would press another strip's foot onto this
 * one's body — and two disjoint ids could never tell the two filters apart.
 */
const PEDALLED_ADDRESSES = [
    { trackId: 'audio-1', deviceId: 'gb' },
    { trackId: 'audio-2', deviceId: 'gb-elsewhere' },
    { trackId: 'audio-2', deviceId: 'gb' },
] as const;

/**
 * Forgets every pedal the cases here press. The latch is module state with no
 * reset of its own, and Reset All Controllers is the message that discharges it
 * — so one case's remembered foot cannot reach the next.
 */
function forgetPressedPedals(): void {
    for (const address of PEDALLED_ADDRESSES) {
        noteLiveMidiControl({ ...address, controller: CC_RESET_ALL_CONTROLLERS, value: 0, channel: 0 });
    }
}

function pressDamper(address: (typeof PEDALLED_ADDRESSES)[number]): void {
    noteLiveMidiControl({ ...address, controller: CC_SUSTAIN_PEDAL, value: 127, channel: 0 });
}

beforeEach(() => {
    setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    forgetPressedPedals();
    apply.mockReset();
    apply.mockResolvedValue(APPLIED);
    mocks.notifyUser.mockReset();
    mocks.markExternalPluginEngineAttached.mockReset();
    nativeLiveGraphSession.backend = createBackend();
    nativeLiveGraphSession.rolling = true;
    nativeLiveGraphSession.lastDeferredChainNotice = null;
    nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'comp']]]);
    nativeLiveGraphSession.pending = Promise.resolve();
    vi.mocked(rearmNativeLiveAutomationWriterInPlace).mockClear();
    vi.mocked(rearmNativeLiveMidiWriterInPlace).mockClear();
    nativeEnginePlayheadFeed.reading = null;
    nativeLiveAutomationWriter.pass = null;
});

describe('mirrorDeviceChainDelta', () => {
    describe('rolling Gluten insertion', () => {
        beforeEach(() => {
            registerCompoundModulationRestore();
        });

        it.each(['applied', 'refused'] as const)(
            'holds one ordered compound batch until the insert is %s',
            async (outcome) => {
                const before = track([]);
                const gluten = device('gluten', {
                    type: 'gluten',
                    parameterValues: { amount: 50, threshold: -18, ratio: 4 },
                });
                const after = track([gluten]);
                const previousProject = trackStore.value;
                const previousCarriers = nativeLiveGraphSession.carriedStripIds;
                nativeLiveGraphSession.carriedStripIds = new Set([after.id]);
                nativeLiveGraphSession.nativeChainByStripId = new Map([[after.id, []]]);
                trackStore.set({ tracks: [after], selectedTrackId: after.id, ghostClips: [] });
                const entered = Promise.withResolvers<AudioGraphCommandBatch>();
                const reply = Promise.withResolvers<AudioGraphApplyResult>();
                apply.mockImplementationOnce((batch) => {
                    entered.resolve(batch);
                    return reply.promise;
                });
                const web = vi.spyOn(readAudioEngine(), 'updateDeviceParam');
                const insert = mirrorDeviceChainDelta({ before, after });
                try {
                    expect((await entered.promise).commands).toEqual([
                        expect.objectContaining({
                            kind: 'insert-device',
                            trackId: after.id,
                            index: 0,
                            device: expect.objectContaining({
                                id: gluten.id,
                                parameterValues: expect.objectContaining({ amount: 50, threshold: -18, ratio: 4 }),
                            }),
                        }),
                    ]);
                    updateDeviceParameters(after.id, gluten.id, [
                        ['amount', 25],
                        ['threshold', -20],
                        ['ratio', 3],
                    ]);
                    expect(web.mock.calls).toEqual([
                        [after.id, gluten.id, 'amount', 25],
                        [after.id, gluten.id, 'threshold', -20],
                        [after.id, gluten.id, 'ratio', 3],
                    ]);
                    expect(apply).toHaveBeenCalledTimes(1);
                    let insertResult: AudioGraphApplyResult = {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'chain busy',
                    };
                    if (outcome === 'applied') {
                        insertResult = {
                            ...APPLIED,
                            reports: [{ kind: 'track', id: after.id, deviceIds: [gluten.id] }],
                        };
                    }
                    reply.resolve(insertResult);
                    await insert;
                    await nativeLiveGraphSession.pending;
                    const writes = apply.mock.calls.flatMap(([batch]) =>
                        batch.commands.filter((command) => command.kind === 'set-device-parameters')
                    );
                    const expectedWrites: AudioGraphCommand[] = [];
                    if (outcome === 'applied') {
                        expectedWrites.push({
                            kind: 'set-device-parameters',
                            target: { trackId: after.id, deviceId: gluten.id },
                            values: { amount: 25, threshold: -20, ratio: 3 },
                        });
                    }
                    expect(writes).toEqual(expectedWrites);
                } finally {
                    reply.resolve(APPLIED);
                    await insert;
                    web.mockRestore();
                    trackStore.set(previousProject);
                    nativeLiveGraphSession.carriedStripIds = previousCarriers;
                }
            }
        );
    });

    it('applies a later Bacteria band write after the bare gain batch queued during insertion', async () => {
        const before = track([]);
        const bacteria = device('bacteria', {
            type: 'bacteria',
            parameterValues: { gain: -6, band1_gain: -18 },
        });
        const after = track([bacteria]);
        const previousProject = trackStore.value;
        const previousCarriers = nativeLiveGraphSession.carriedStripIds;
        nativeLiveGraphSession.carriedStripIds = new Set([after.id]);
        nativeLiveGraphSession.nativeChainByStripId = new Map([[after.id, []]]);
        trackStore.set({ tracks: [after], selectedTrackId: after.id, ghostClips: [] });

        const entered = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<AudioGraphApplyResult>();
        apply.mockImplementationOnce(() => {
            entered.resolve();
            return reply.promise;
        });
        const insert = mirrorDeviceChainDelta({ before, after });
        try {
            await entered.promise;
            updateDeviceParam(after.id, bacteria.id, 'gain', 6);
            updateDeviceParam(after.id, bacteria.id, 'band0_gain', -12);
            expect(apply).toHaveBeenCalledTimes(1);

            reply.resolve({ ...APPLIED, reports: [{ kind: 'track', id: after.id, deviceIds: [bacteria.id] }] });
            await insert;
            await nativeLiveGraphSession.pending;
            const writes = apply.mock.calls.flatMap(([batch]) =>
                batch.commands.filter((command) => command.kind === 'set-device-parameters')
            );
            expect(writes.map((write) => write.values)).toEqual([
                { band0_gain: 6, band2_gain: 6, band3_gain: 6, band4_gain: 6, band5_gain: 6 },
                { band0_gain: -12 },
            ]);
        } finally {
            reply.resolve(APPLIED);
            await insert;
            trackStore.set(previousProject);
            nativeLiveGraphSession.carriedStripIds = previousCarriers;
        }
    });

    describe('rolling stock Gain insertion', () => {
        const tone = device('tone', {
            type: 'external-plugin',
            externalPluginId: 'clap:com.sourdaw.harness-tone',
            externalInstanceId: 'tone-instance',
        });
        const gain = device('gain', { type: 'builtin-gain', parameterValues: { 'gain-level': 0 } });
        const before = track([tone]);
        const after = track([tone, gain]);
        const gainInserted: AudioGraphApplyResult = {
            ...APPLIED,
            admittedBatch: 5,
            reports: [{ kind: 'track', id: after.id, deviceIds: [tone.id, gain.id] }],
        };
        let previousCarriers: typeof nativeLiveGraphSession.carriedStripIds;
        let previousProject: typeof trackStore.value;
        let previousEpoch: number;

        function setProjectTrack(next: Track): void {
            trackStore.set({ tracks: [next], selectedTrackId: next.id, ghostClips: [] });
        }

        function holdGainInsert() {
            const entered = Promise.withResolvers<AudioGraphCommandBatch>();
            const reply = Promise.withResolvers<AudioGraphApplyResult>();
            apply.mockImplementationOnce((batch) => {
                entered.resolve(batch);
                return reply.promise;
            });
            return { entered: entered.promise, reply, insert: mirrorDeviceChainDelta({ before, after }) };
        }

        function holdRearmAfterReadback() {
            const entered = Promise.withResolvers<void>();
            const rearm = Promise.withResolvers<void>();
            vi.mocked(rearmNativeLiveMidiWriterInPlace).mockImplementationOnce(() => {
                entered.resolve();
                return rearm.promise;
            });
            return { entered: entered.promise, complete: rearm.resolve };
        }

        function writeGain(value: number): void {
            updateDeviceParam(after.id, gain.id, 'gain-level', value);
        }

        function nativeParameterWrites(): readonly AudioGraphCommand[] {
            return apply.mock.calls.flatMap(([batch]) =>
                batch.commands.filter((command) => command.kind === 'set-device-parameters')
            );
        }

        function gainWrite(value: number): AudioGraphCommand {
            return {
                kind: 'set-device-parameters',
                target: { trackId: after.id, deviceId: gain.id },
                values: { gain_db: value },
            };
        }

        beforeEach(() => {
            previousCarriers = nativeLiveGraphSession.carriedStripIds;
            previousProject = trackStore.value;
            previousEpoch = nativeLiveGraphSession.rearmEpoch;
            nativeLiveGraphSession.carriedStripIds = new Set([after.id]);
            nativeLiveGraphSession.nativeChainByStripId = new Map([[after.id, [tone.id]]]);
            setProjectTrack(after);
        });

        afterEach(() => {
            trackStore.set(previousProject);
            nativeLiveGraphSession.carriedStripIds = previousCarriers;
            nativeLiveGraphSession.rearmEpoch = previousEpoch;
        });

        it.each(['before native insert reply', 'after native insert reply'] as const)(
            'sends a rolling stock Gain write %s',
            async (timing) => {
                const { entered, reply, insert } = holdGainInsert();
                const webAudioWrite = vi.spyOn(readAudioEngine(), 'updateDeviceParam');
                try {
                    expect((await entered).commands).toEqual([
                        expect.objectContaining({
                            kind: 'insert-device',
                            trackId: after.id,
                            index: 1,
                            device: expect.objectContaining({ id: gain.id, parameterValues: { gain_db: 0 } }),
                        }),
                    ]);
                    if (timing === 'after native insert reply') {
                        reply.resolve(gainInserted);
                        await insert;
                    }

                    writeGain(-6);
                    expect(webAudioWrite).toHaveBeenCalledExactlyOnceWith(after.id, gain.id, 'gain-level', -6);
                    expect(apply).toHaveBeenCalledTimes(1);
                    reply.resolve(gainInserted);
                    expect(await insert).toEqual({ outcome: 'mirrored' });
                    await nativeLiveGraphSession.pending;
                    expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual([tone.id, gain.id]);
                    expect(nativeParameterWrites()).toEqual([gainWrite(-6)]);
                } finally {
                    webAudioWrite.mockRestore();
                    reply.resolve(gainInserted);
                    await insert;
                }
            }
        );

        describe('a late-hosted strip outside the native carrier sets', () => {
            let previousDownstream: typeof nativeLiveGraphSession.downstreamStripIds;
            let previousShadowed: boolean;
            let previousAuditionSuppressed: boolean;

            beforeEach(() => {
                previousDownstream = nativeLiveGraphSession.downstreamStripIds;
                previousShadowed = nativeLiveGraphSession.monitorShadowed;
                previousAuditionSuppressed = nativeLiveGraphSession.auditionOutputSuppressed;
                nativeLiveGraphSession.carriedStripIds = new Set();
                nativeLiveGraphSession.downstreamStripIds = new Set();
                nativeLiveGraphSession.monitorShadowed = false;
                nativeLiveGraphSession.auditionOutputSuppressed = false;
                nativeLiveGraphSession.nativeChainByStripId = new Map([[before.id, []]]);
                setProjectTrack(before);
            });

            afterEach(() => {
                nativeLiveGraphSession.downstreamStripIds = previousDownstream;
                nativeLiveGraphSession.monitorShadowed = previousShadowed;
                nativeLiveGraphSession.auditionOutputSuppressed = previousAuditionSuppressed;
            });

            async function spliceTone(): Promise<void> {
                apply.mockResolvedValueOnce({
                    acceptance: 'accepted',
                    application: 'applied',
                    runtimeRevision: 1,
                    reports: [{ kind: 'track', id: before.id, deviceIds: [tone.id] }],
                });
                expect(await nativeLiveGraphSessionSplice({ instanceId: 'tone-instance' })).toEqual({
                    outcome: 'spliced',
                });
            }

            it.each(['before native insert reply', 'after native insert reply'] as const)(
                'sends a Gain write to the realized late-hosted rack %s',
                async (timing) => {
                    await spliceTone();
                    expect(nativeLiveGraphSession.carriedStripIds.has(after.id)).toBe(false);
                    expect(nativeLiveGraphSession.downstreamStripIds.has(after.id)).toBe(false);
                    setProjectTrack(after);
                    const { entered, reply, insert } = holdGainInsert();
                    const webAudioWrite = vi.spyOn(readAudioEngine(), 'updateDeviceParam');
                    try {
                        expect((await entered).commands).toEqual([
                            expect.objectContaining({
                                kind: 'insert-device',
                                trackId: after.id,
                                index: 1,
                                device: expect.objectContaining({ id: gain.id, parameterValues: { gain_db: 0 } }),
                            }),
                        ]);
                        if (timing === 'after native insert reply') {
                            reply.resolve(gainInserted);
                            await insert;
                        }
                        writeGain(-6);
                        expect(webAudioWrite).toHaveBeenCalledExactlyOnceWith(after.id, gain.id, 'gain-level', -6);
                        expect(apply).toHaveBeenCalledTimes(2);
                        reply.resolve(gainInserted);
                        expect(await insert).toEqual({ outcome: 'mirrored' });
                        await nativeLiveGraphSession.pending;
                        expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual([tone.id, gain.id]);
                        expect(nativeParameterWrites()).toEqual([gainWrite(-6)]);
                    } finally {
                        webAudioWrite.mockRestore();
                        reply.resolve(gainInserted);
                        await insert;
                    }
                }
            );

            async function prepareHostedGain(timing: 'before reply' | 'after reply') {
                await spliceTone();
                setProjectTrack(after);
                const held = holdGainInsert();
                await held.entered;
                if (timing === 'after reply') {
                    held.reply.resolve(gainInserted);
                    await held.insert;
                }
                return held;
            }

            it('sends early and acknowledged values in FIFO order across immutable project edits', async () => {
                const { reply, insert } = await prepareHostedGain('before reply');
                try {
                    writeGain(-6);
                    writeGain(-9);
                    setProjectTrack(track([tone, { ...gain, parameterValues: { 'gain-level': -9 } }]));
                    reply.resolve(gainInserted);
                    await insert;
                    writeGain(-3);
                    writeGain(-2);
                    await nativeLiveGraphSession.pending;
                    expect(nativeParameterWrites()).toEqual([
                        gainWrite(-6),
                        gainWrite(-9),
                        gainWrite(-3),
                        gainWrite(-2),
                    ]);
                } finally {
                    reply.resolve(gainInserted);
                    await nativeLiveGraphSession.pending;
                }
            });

            it.each(['Web Audio only', 'host absent from readback', 'shadowed'] as const)(
                'keeps Gain writes on Web Audio while %s',
                async (state) => {
                    if (state === 'shadowed') {
                        await spliceTone();
                        nativeLiveGraphSession.monitorShadowed = true;
                    }
                    const initial = state === 'Web Audio only' ? track([]) : before;
                    const next = state === 'Web Audio only' ? track([gain]) : after;
                    const reportedIds = state === 'shadowed' ? [tone.id, gain.id] : [gain.id];
                    setProjectTrack(next);
                    const entered = Promise.withResolvers<void>();
                    const reply = Promise.withResolvers<AudioGraphApplyResult>();
                    apply.mockImplementationOnce(() => {
                        entered.resolve();
                        return reply.promise;
                    });
                    const insert = mirrorDeviceChainDelta({ before: initial, after: next });
                    const webAudioWrite = vi.spyOn(readAudioEngine(), 'updateDeviceParam');
                    const applied = {
                        ...APPLIED,
                        reports: [{ kind: 'track' as const, id: after.id, deviceIds: reportedIds }],
                    };
                    try {
                        await entered.promise;
                        writeGain(-6);
                        reply.resolve(applied);
                        expect(await insert).toEqual({ outcome: 'mirrored' });
                        writeGain(-2);
                        await nativeLiveGraphSession.pending;
                        expect(webAudioWrite.mock.calls).toEqual([
                            [after.id, gain.id, 'gain-level', -6],
                            [after.id, gain.id, 'gain-level', -2],
                        ]);
                        expect(nativeParameterWrites()).toEqual([]);
                    } finally {
                        webAudioWrite.mockRestore();
                        reply.resolve(applied);
                        await nativeLiveGraphSession.pending;
                    }
                }
            );

            it.each([
                {
                    outcome: 'declined',
                    result: { acceptance: 'rejected', application: 'not-applied', reason: 'chain busy' },
                },
                {
                    outcome: 'mirrored',
                    result: { ...APPLIED, reports: [{ kind: 'track', id: after.id, deviceIds: [tone.id] }] },
                },
            ] satisfies readonly { outcome: string; result: AudioGraphApplyResult }[])(
                'does not address Gain without its own positive insert report ($outcome)',
                async ({ outcome, result }) => {
                    const { reply, insert } = await prepareHostedGain('before reply');
                    try {
                        writeGain(-6);
                        reply.resolve(result);
                        expect(await insert).toMatchObject({ outcome });
                        writeGain(-2);
                        await nativeLiveGraphSession.pending;
                        expect(nativeParameterWrites()).toEqual([]);
                    } finally {
                        reply.resolve(result);
                        await nativeLiveGraphSession.pending;
                    }
                }
            );

            describe.each(['before reply', 'after reply'] as const)('%s', (timing) => {
                it.each([
                    { name: 'the track left the project', change: () => trackStore.set(null) },
                    { name: 'Gain left the project', change: () => setProjectTrack(before) },
                    { name: 'the host left the project', change: () => setProjectTrack(track([gain])) },
                    {
                        name: 'the host instance was replaced',
                        change: () => setProjectTrack(track([{ ...tone, externalInstanceId: 'successor-tone' }, gain])),
                    },
                    {
                        name: 'the backend changed',
                        change: () => {
                            nativeLiveGraphSession.backend = createBackend();
                        },
                    },
                    {
                        name: 'the play epoch changed',
                        change: () => {
                            nativeLiveGraphSession.rearmEpoch += 1;
                        },
                    },
                ])('drops the edit when $name before dispatch', async ({ change }) => {
                    const { reply, insert } = await prepareHostedGain(timing);
                    const blocker = Promise.withResolvers<void>();
                    void queueOnNativeLiveGraphSession(() => blocker.promise);
                    try {
                        writeGain(-6);
                        change();
                        reply.resolve(gainInserted);
                        expect(await insert).toEqual({ outcome: 'mirrored' });
                        blocker.resolve();
                        await nativeLiveGraphSession.pending;
                        expect(nativeParameterWrites()).toEqual([]);
                    } finally {
                        reply.resolve(gainInserted);
                        blocker.resolve();
                        await nativeLiveGraphSession.pending;
                    }
                });

                it('drops the edit when the release queue reports that the host left the native strip', async () => {
                    const { reply, insert } = await prepareHostedGain(timing);
                    try {
                        const release = recordNativeChainReleases([{ id: after.id, deviceIds: [gain.id] }]);
                        writeGain(-6);
                        reply.resolve(gainInserted);
                        await release;
                        await nativeLiveGraphSession.pending;
                        expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual([gain.id]);
                        expect(nativeParameterWrites()).toEqual([]);
                    } finally {
                        reply.resolve(gainInserted);
                        await insert;
                    }
                });

                it('drops the earlier edit when a mirrored removal and restore reuse the host ID', async () => {
                    const { reply, insert } = await prepareHostedGain(timing);
                    try {
                        writeGain(-6);
                        const withoutHost = track([gain]);
                        setProjectTrack(withoutHost);
                        apply.mockResolvedValueOnce({
                            ...APPLIED,
                            reports: [{ kind: 'track', id: after.id, deviceIds: [gain.id] }],
                        });
                        const remove = mirrorDeviceChainDelta({ before: after, after: withoutHost });
                        setProjectTrack(after);
                        apply.mockResolvedValueOnce(gainInserted);
                        const restore = mirrorDeviceChainDelta({ before: withoutHost, after });
                        reply.resolve(gainInserted);
                        expect(await remove).toEqual({ outcome: 'mirrored' });
                        expect(await restore).toEqual({ outcome: 'mirrored' });
                        await nativeLiveGraphSession.pending;
                        expect(nativeParameterWrites()).toEqual([]);
                    } finally {
                        reply.resolve(gainInserted);
                        await insert;
                    }
                });

                it.each(['queued stop', 'graph reset before queued stop'] as const)(
                    'drops the edit across %s',
                    async (boundary) => {
                        const { auditionEpoch, rearmClaimed } = nativeLiveGraphSession;
                        const { reply, insert } = await prepareHostedGain(timing);
                        try {
                            if (boundary === 'graph reset before queued stop') {
                                writeGain(-6);
                            }
                            const stop = stopNativeLiveGraphSession({ positionSeconds: 2 });
                            if (boundary === 'queued stop') {
                                writeGain(-6);
                            } else {
                                resetAudioGraph();
                                const successorGain = { ...gain, parameterValues: { 'gain-level': -12 } };
                                setProjectTrack(track([tone, successorGain]));
                            }
                            reply.resolve(gainInserted);
                            expect(await insert).toEqual({ outcome: 'mirrored' });
                            expect(await stop).toEqual({ outcome: 'stopped' });
                            await nativeLiveGraphSession.pending;
                            expect(nativeParameterWrites()).toEqual([]);
                            expect(apply.mock.calls.at(-1)?.[0].commands).toEqual([
                                { kind: 'set-transport', playing: false, positionSeconds: 2 },
                            ]);
                        } finally {
                            reply.resolve(gainInserted);
                            await nativeLiveGraphSession.pending;
                            nativeLiveGraphSession.auditionEpoch = auditionEpoch;
                            nativeLiveGraphSession.rearmClaimed = rearmClaimed;
                        }
                    }
                );
            });

            it('sends an acknowledged edit across an equivalent fresh native strip report', async () => {
                await prepareHostedGain('after reply');
                const previous = nativeLiveGraphSession.nativeChainByStripId.get(after.id);
                const refresh = queueOnNativeLiveGraphSession(async () => {
                    recordNativeChains([{ kind: 'track', id: after.id, deviceIds: [tone.id, gain.id] }]);
                });
                writeGain(-6);
                await refresh;
                await nativeLiveGraphSession.pending;
                const observed = nativeLiveGraphSession.nativeChainByStripId.get(after.id);
                expect(observed).toEqual([tone.id, gain.id]);
                expect(observed).not.toBe(previous);
                expect(nativeParameterWrites()).toEqual([gainWrite(-6)]);
            });
        });

        it('sends writes in order across queued, in-flight and acknowledged insertion', async () => {
            const priorBatch = Promise.withResolvers<void>();
            void queueOnNativeLiveGraphSession(() => priorBatch.promise);
            const { entered, reply, insert } = holdGainInsert();
            try {
                writeGain(-6);
                expect(apply).not.toHaveBeenCalled();
                priorBatch.resolve();
                await entered;
                writeGain(-12);
                setProjectTrack(track([tone, { ...gain, parameterValues: { 'gain-level': -12 } }]));
                expect(apply).toHaveBeenCalledTimes(1);
                reply.resolve(gainInserted);
                await insert;
                writeGain(-3);
                await nativeLiveGraphSession.pending;
                expect(nativeParameterWrites()).toEqual([gainWrite(-6), gainWrite(-12), gainWrite(-3)]);
            } finally {
                priorBatch.resolve();
                reply.resolve(gainInserted);
                await insert;
            }
        });

        it.each([
            {
                name: 'refused',
                response: { acceptance: 'rejected', application: 'not-applied', reason: 'chain busy' },
                outcome: 'declined',
            },
            { name: 'reported without Gain', response: APPLIED, outcome: 'mirrored' },
        ] satisfies readonly { name: string; response: AudioGraphApplyResult; outcome: string }[])(
            'drops a pending write when its insert is $name even if a later batch installs Gain',
            async ({ response, outcome }) => {
                const { entered, reply, insert } = holdGainInsert();
                try {
                    await entered;
                    apply.mockResolvedValueOnce(gainInserted);
                    const laterInsert = mirrorDeviceChainDelta({ before, after });
                    writeGain(-6);
                    reply.resolve(response);
                    expect(await insert).toMatchObject({ outcome });
                    expect(await laterInsert).toEqual({ outcome: 'mirrored' });
                    await nativeLiveGraphSession.pending;
                    expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual([tone.id, gain.id]);
                    expect(nativeParameterWrites()).toEqual([]);
                } finally {
                    reply.resolve(gainInserted);
                    await insert;
                }
            }
        );

        it.each(['before readback', 'during rearm'] as const)(
            'drops the old write when Gain is removed and restored under the same id %s',
            async (timing) => {
                const rearm = holdRearmAfterReadback();
                const { entered, reply, insert } = holdGainInsert();
                try {
                    await entered;
                    writeGain(-6);
                    if (timing === 'during rearm') {
                        reply.resolve(gainInserted);
                        await rearm.entered;
                    }
                    const expectedChain = timing === 'during rearm' ? [tone.id, gain.id] : [tone.id];
                    expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual(expectedChain);
                    setProjectTrack(before);
                    apply.mockResolvedValueOnce({
                        ...APPLIED,
                        reports: [{ kind: 'track', id: after.id, deviceIds: [tone.id] }],
                    });
                    const remove = mirrorDeviceChainDelta({ before: after, after: before });
                    const restored = track([tone, { ...gain, parameterValues: { 'gain-level': -12 } }]);
                    setProjectTrack(restored);
                    apply.mockResolvedValueOnce(gainInserted);
                    const addBack = mirrorDeviceChainDelta({ before, after: restored });
                    writeGain(-3);
                    reply.resolve(gainInserted);
                    rearm.complete();
                    expect(await remove).toEqual({ outcome: 'mirrored' });
                    expect(await addBack).toEqual({ outcome: 'mirrored' });
                    await nativeLiveGraphSession.pending;
                    expect(nativeParameterWrites()).toEqual([gainWrite(-3)]);
                    expect(apply.mock.calls.at(-2)?.[0].commands).toEqual([
                        expect.objectContaining({
                            kind: 'insert-device',
                            trackId: after.id,
                            device: expect.objectContaining({ id: gain.id, parameterValues: { gain_db: -12 } }),
                        }),
                    ]);
                } finally {
                    reply.resolve(gainInserted);
                    rearm.complete();
                    await insert;
                }
            }
        );

        it('drops the restored Gain write when the applied batch inserts only its neighbor', async () => {
            const { entered, reply, insert } = holdGainInsert();
            try {
                await entered;
                setProjectTrack(before);
                apply.mockResolvedValueOnce({
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: 'chain busy',
                });
                const remove = mirrorDeviceChainDelta({ before: after, after: before });

                const eq = device('eq', { type: 'builtin-eq' });
                const restored = track([tone, gain, eq]);
                const reportedIds = [tone.id, gain.id, eq.id];
                setProjectTrack(restored);
                apply.mockResolvedValueOnce({
                    ...APPLIED,
                    reports: [{ kind: 'track', id: after.id, deviceIds: reportedIds }],
                });
                const addBack = mirrorDeviceChainDelta({ before, after: restored });
                writeGain(-6);

                reply.resolve(gainInserted);
                expect(await insert).toEqual({ outcome: 'mirrored' });
                expect(await remove).toEqual({ outcome: 'declined', reason: 'chain busy' });
                expect(await addBack).toEqual({ outcome: 'mirrored' });
                await nativeLiveGraphSession.pending;
                expect(apply.mock.calls[1]?.[0].commands).toEqual([
                    { kind: 'remove-device', trackId: after.id, deviceId: gain.id },
                ]);
                expect(apply.mock.calls[2]?.[0].commands).toEqual([
                    expect.objectContaining({
                        kind: 'insert-device',
                        trackId: after.id,
                        index: 2,
                        device: expect.objectContaining({ id: eq.id, type: eq.type }),
                    }),
                ]);
                expect(nativeLiveGraphSession.nativeChainByStripId.get(after.id)).toEqual(reportedIds);
                expect(nativeParameterWrites()).toEqual([]);
            } finally {
                reply.resolve(gainInserted);
                await insert;
            }
        });

        it('drops an outgoing project write when the graph resets before native stop reaches the queue', async () => {
            const { auditionEpoch, rearmClaimed, downstreamStripIds } = nativeLiveGraphSession;
            const positionSeconds = 2;
            const { entered, reply, insert } = holdGainInsert();
            try {
                await entered;
                writeGain(-6);
                const stop = stopNativeLiveGraphSession({ positionSeconds });
                resetAudioGraph();
                const successorGain = { ...gain, parameterValues: { 'gain-level': -12 } };
                setProjectTrack(track([tone, successorGain]));
                expect(nativeLiveGraphSession.rearmEpoch).toBe(previousEpoch);
                expect(apply).toHaveBeenCalledTimes(1);

                reply.resolve(gainInserted);
                expect(await insert).toEqual({ outcome: 'mirrored' });
                expect(await stop).toEqual({ outcome: 'stopped' });
                expect(nativeParameterWrites()).toEqual([]);
                expect(apply.mock.calls.slice(1).flatMap(([batch]) => batch.commands)).toEqual([
                    { kind: 'set-transport', playing: false, positionSeconds },
                ]);
            } finally {
                reply.resolve(gainInserted);
                await nativeLiveGraphSession.pending;
                nativeLiveGraphSession.auditionEpoch = auditionEpoch;
                nativeLiveGraphSession.rearmClaimed = rearmClaimed;
                nativeLiveGraphSession.downstreamStripIds = downstreamStripIds;
            }
        });

        it.each([
            { name: 'the project removed the device', supersede: () => setProjectTrack(before) },
            {
                name: 'the project put another body at the id',
                supersede: () => setProjectTrack(track([tone, { ...gain, type: 'builtin-eq' }])),
            },
            {
                name: 'the backend was replaced',
                supersede: () => {
                    nativeLiveGraphSession.backend = createBackend();
                },
            },
            {
                name: 'a new play was requested',
                supersede: () => {
                    nativeLiveGraphSession.rearmEpoch += 1;
                },
            },
            {
                name: 'the strip lost carry',
                supersede: () => {
                    nativeLiveGraphSession.carriedStripIds = new Set();
                },
            },
        ])('drops a pending write when $name after readback and before dispatch', async ({ supersede }) => {
            const rearm = holdRearmAfterReadback();
            const { entered, reply, insert } = holdGainInsert();
            try {
                await entered;
                writeGain(-6);
                reply.resolve(gainInserted);
                await rearm.entered;
                supersede();
                rearm.complete();
                expect(await insert).toEqual({ outcome: 'mirrored' });
                await nativeLiveGraphSession.pending;
                expect(nativeParameterWrites()).toEqual([]);
            } finally {
                reply.resolve(gainInserted);
                rearm.complete();
                await insert;
            }
        });
    });

    it('sends nothing when no native session is open', async () => {
        nativeLiveGraphSession.backend = null;

        const result = await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'no session' });
        expect(apply).not.toHaveBeenCalled();
    });

    // The next play sends the whole topology built from project truth as it
    // stands then, so a parked session owes this change nothing.
    it('sends nothing while the session is parked', async () => {
        nativeLiveGraphSession.rolling = false;

        const result = await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'parked' });
        expect(apply).not.toHaveBeenCalled();
    });

    // A track added since the topology went out has no strip to edit, and
    // nothing here creates one — `insert-device` on an unknown strip refuses
    // the batch.
    it('sends nothing for a strip this session never built', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map();

        const result = await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'strip not built' });
        expect(apply).not.toHaveBeenCalled();
    });

    // The removed device was degraded when the strip was built, so the engine
    // never held it and there is nothing to unlink.
    it('sends nothing when the change touches only devices the engine never held', async () => {
        const result = await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp'), device('degraded')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'nothing to mirror' });
        expect(apply).not.toHaveBeenCalled();
    });

    /**
     * A newly inserted Fermenter goes through `editChain`, the other producer
     * of `insert-device`. Same requirement as a rebuild: the engine names this
     * built-in's parameters by its own vocabulary, not project truth's ids.
     */
    it('projects a newly inserted fermenter device onto the engine parameter names', async () => {
        const ferm = device('ferm', {
            type: 'fermenter',
            parameterValues: { oscEngine: 2, filterCutoff: 0.5 },
        });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), ferm]),
        });

        expect(sentCommands()).toEqual([
            {
                kind: 'insert-device',
                trackId: 'audio-1',
                device: {
                    ...ferm,
                    parameterValues: expect.objectContaining({
                        engine: 2,
                        cutoff: 0.5,
                        eq_low_freq: 100,
                        eq_high_freq: 8000,
                        delay_time: 375,
                    }),
                },
                index: 2,
            },
        ]);
        const inserted = sentCommands()[0];
        if (!inserted || inserted.kind !== 'insert-device') {
            throw new Error('Expected the Fermenter to be inserted');
        }
        expect(inserted.device.parameterValues).not.toHaveProperty('oscEngine');
        expect(inserted.device.parameterValues).not.toHaveProperty('filterCutoff');
    });

    it('records the reports of the batch the engine applied', async () => {
        apply.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['eq', 'comp', 'knead'] }],
        });

        const result = await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), device('knead')]),
        });

        expect(result).toEqual({ outcome: 'mirrored' });
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual(['eq', 'comp', 'knead']);
    });

    it('rebuilds reordered stock EQ and hosted plugin together during playback', async () => {
        const plugin = device('plugin', {
            type: 'external-plugin',
            externalPluginId: 'clap:com.example.clip',
            externalInstanceId: 'instance-1',
        });
        const eq = device('eq', {
            type: 'builtin-eq',
            parameterValues: { 'eq-high-gain': 12 },
        });
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['plugin', 'eq']]]);
        apply.mockResolvedValue({
            ...APPLIED,
            admittedBatch: 12,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['eq', 'plugin'] }],
        });

        const result = await mirrorDeviceChainDelta({
            before: track([plugin, eq]),
            after: track([eq, plugin]),
        });

        expect(result).toEqual({ outcome: 'mirrored' });
        expect(sentCommands()).toEqual([
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'plugin' },
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'eq' },
            {
                kind: 'insert-device',
                trackId: 'audio-1',
                device: { ...eq, parameterValues: { high_gain: 12 } },
                index: 0,
            },
            { kind: 'insert-device', trackId: 'audio-1', device: plugin, index: 1 },
        ]);
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual(['eq', 'plugin']);
        expect(rearmNativeLiveAutomationWriterInPlace).toHaveBeenCalledWith(
            expect.objectContaining({ provenAfterBatch: 12 })
        );
    });

    it('discharges an insertion an earlier grouped step already placed in the reported native chain', async () => {
        const result = await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'nothing to mirror' });
        expect(apply).not.toHaveBeenCalled();
    });

    it('does not rebuild a reorder an earlier grouped step already placed in the reported native order', async () => {
        const result = await mirrorDeviceChainDelta({
            before: track([device('comp'), device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(result).toEqual({ outcome: 'skipped', reason: 'nothing to mirror' });
        expect(apply).not.toHaveBeenCalled();
    });

    /**
     * The whole point of counting the index against the engine's chain. The
     * project chain is [eq, degraded, comp, knead] and the engine holds
     * [eq, comp]: read off the project, the new device would go in at 3 and
     * clamp to the end by luck — but the same arithmetic one device earlier
     * puts a device on the wrong side of its neighbour, so the index is the
     * count of devices ahead of it the engine actually has.
     */
    it('counts an insert index against the engine chain, not the project chain', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'comp']]]);

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('degraded'), device('comp')]),
            after: track([device('eq'), device('degraded'), device('knead'), device('comp')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'insert-device', trackId: 'audio-1', device: device('knead'), index: 1 },
        ]);
    });

    // Removals land first and the inserts are counted against what is left, so
    // an insert cannot be placed against a slot the same batch is about to
    // vacate.
    it('counts insert indices against the chain the removals in the same batch leave behind', async () => {
        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('comp'), device('knead')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'eq' },
            { kind: 'insert-device', trackId: 'audio-1', device: device('knead'), index: 1 },
        ]);
    });

    /**
     * There is no command that moves a device the engine already holds, so a
     * reorder is the chain taken down and built back in one batch. The batch
     * applies at a single block boundary, so the strip is never observed
     * holding half of each order.
     */
    it('rebuilds the whole chain in one batch when the devices only changed order', async () => {
        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('comp'), device('eq')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'eq' },
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'comp' },
            { kind: 'insert-device', trackId: 'audio-1', device: device('comp'), index: 0 },
            { kind: 'insert-device', trackId: 'audio-1', device: device('eq'), index: 1 },
        ]);
    });

    /**
     * A rebuild builds every body again with its pedals up, and the engine
     * never lifts one itself — so a damper held while an effect is dragged past
     * the Grand Boule has to ride the rebuild's own batch, behind the
     * `insert-device` that puts the body back. Without it the native body damps
     * the next key the player releases while the Web Audio twin, whose nodes a
     * reorder reuses, goes on sustaining.
     *
     * The other track's remembered pedal stays where it is: this batch rebuilds
     * one strip, and a controller addressed at a strip it does not touch would
     * press a pedal onto a body that never lost it.
     */
    it('presses the remembered pedals of the rebuilt track back inside the rebuild batch', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'gb']]]);
        const grandBoule = device('gb', { type: 'grand-boule' });
        pressDamper({ trackId: 'audio-1', deviceId: 'gb' });
        pressDamper({ trackId: 'audio-2', deviceId: 'gb-elsewhere' });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), grandBoule]),
            after: track([grandBoule, device('eq')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'eq' },
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'gb' },
            { kind: 'insert-device', trackId: 'audio-1', device: grandBoule, index: 0 },
            { kind: 'insert-device', trackId: 'audio-1', device: device('eq'), index: 1 },
            {
                kind: 'send-midi-control',
                target: { trackId: 'audio-1', deviceId: 'gb' },
                controller: 64,
                value: 127,
                channel: 0,
            },
        ]);
    });

    /**
     * Two tracks stand on a damper under the same device id, and only the
     * rebuilt track's reaches the batch.
     *
     * The engine refuses a controller naming a device some other strip holds,
     * and it refuses the whole batch with it — so a filter that matched device
     * ids alone would turn a chain reorder into a play button that mirrors
     * nothing. Same id on both tracks is what makes the track comparison
     * observable at all.
     */
    it("carries only the rebuilt track's pedal when another track latched the same device id", async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'gb']]]);
        const grandBoule = device('gb', { type: 'grand-boule' });
        pressDamper({ trackId: 'audio-1', deviceId: 'gb' });
        pressDamper({ trackId: 'audio-2', deviceId: 'gb' });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), grandBoule]),
            after: track([grandBoule, device('eq')]),
        });

        expect(sentCommands().filter((command) => command.kind === 'send-midi-control')).toEqual([
            {
                kind: 'send-midi-control',
                target: { trackId: 'audio-1', deviceId: 'gb' },
                controller: 64,
                value: 127,
                channel: 0,
            },
        ]);
    });

    /**
     * An edit that inserts a device builds a body too, and the latch can
     * already know its id: undoing a removal restores the same device under
     * the same id, so the player's foot is remembered for a body that has just
     * come back up with its pedals raised. The controller rides behind that
     * insert for the reason a rebuild's does — the mapper registers the device
     * before it reads the controller that names it.
     */
    it('presses a remembered pedal back behind the insert an edit makes', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq']]]);
        const grandBoule = device('gb', { type: 'grand-boule' });
        pressDamper({ trackId: 'audio-1', deviceId: 'gb' });

        await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), grandBoule]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'insert-device', trackId: 'audio-1', device: grandBoule, index: 1 },
            {
                kind: 'send-midi-control',
                target: { trackId: 'audio-1', deviceId: 'gb' },
                controller: 64,
                value: 127,
                channel: 0,
            },
        ]);
    });

    // The other half of that rule: a body nobody's foot is on takes no
    // controller, which would otherwise press a pedal the player is not
    // standing on.
    it('appends no controller to an edit that inserts a device with no remembered pedal', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq']]]);

        await mirrorDeviceChainDelta({
            before: track([device('eq')]),
            after: track([device('eq'), device('comp')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'insert-device', trackId: 'audio-1', device: device('comp'), index: 1 },
        ]);
    });

    // A foot on no pedal is nothing to press back, and a controller sent for
    // one would latch a pedal the player is not standing on.
    it('appends no controller to a rebuild when no pedal is remembered', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'gb']]]);
        const grandBoule = device('gb', { type: 'grand-boule' });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), grandBoule]),
            after: track([grandBoule, device('eq')]),
        });

        expect(sentCommands().filter((command) => command.kind === 'send-midi-control')).toEqual([]);
    });

    /**
     * A rebuilt Fermenter must reach the engine under its own vocabulary: the
     * mapper resolves `parameterValues` by name against the built-in's own
     * names, and refuses the whole batch over a camelCase id it does not hold.
     */
    it('projects a rebuilt fermenter device onto the engine parameter names', async () => {
        const ferm = device('ferm', {
            type: 'fermenter',
            parameterValues: { oscEngine: 2, filterCutoff: 0.5 },
        });
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['ferm', 'comp']]]);

        await mirrorDeviceChainDelta({
            before: track([ferm, device('comp')]),
            after: track([device('comp'), ferm]),
        });

        const insert = sentCommands().find(
            (command): command is Extract<AudioGraphCommand, { kind: 'insert-device' }> =>
                command.kind === 'insert-device' && command.device.id === 'ferm'
        );
        expect(insert?.device.parameterValues).toMatchObject({
            engine: 2,
            cutoff: 0.5,
            eq_low_freq: 100,
            eq_high_freq: 8000,
            delay_time: 375,
        });
        expect(insert?.device.parameterValues).not.toHaveProperty('oscEngine');
        expect(insert?.device.parameterValues).not.toHaveProperty('filterCutoff');
    });

    /**
     * The device the engineer added is on project truth and audible through Web
     * Audio; the native strip cannot host it until the carrier law reads the
     * new chain, which is the next play. Left unsaid this is a device that does
     * nothing with no account of why.
     */
    it('leaves the record alone and says the change is deferred when the engine refuses', async () => {
        apply.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'insert-device: no native realisation for "dutch-oven"',
        });

        const result = await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), device('oven', { name: 'Dutch Oven' })]),
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'insert-device: no native realisation for "dutch-oven"',
        });
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual(['eq', 'comp']);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            '"Dutch Oven" on "Lead" takes effect on the next play: insert-device: no native realisation for "dutch-oven"',
            'warning'
        );
    });

    // The same refusal twice is the same news twice.
    it('says a repeated deferral once', async () => {
        apply.mockResolvedValue({ acceptance: 'rejected', application: 'not-applied', reason: 'chain at capacity' });
        const change = {
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), device('oven', { name: 'Dutch Oven' })]),
        };

        await mirrorDeviceChainDelta(change);
        await mirrorDeviceChainDelta(change);

        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('keeps a declined removal in the next edit instead of leaving the removed device sounding', async () => {
        apply.mockResolvedValueOnce({ acceptance: 'rejected', application: 'not-applied', reason: 'chain busy' });
        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('comp')]),
        });

        await mirrorDeviceChainDelta({
            before: track([device('comp')]),
            after: track([device('comp'), device('knead')]),
        });

        expect(apply.mock.calls[1]?.[0].commands).toEqual([
            { kind: 'remove-device', trackId: 'audio-1', deviceId: 'eq' },
            { kind: 'insert-device', trackId: 'audio-1', device: device('knead'), index: 1 },
        ]);
    });

    /**
     * The caller is a project mutation whose Web Audio delta has already
     * landed. An unreadable answer from the bridge is the mirror's problem, not
     * the mutation's, so it reaches the caller as a rejection it chose to
     * observe rather than as an unwind it did not.
     */
    it('rejects rather than resolving when the bridge answer cannot be read', async () => {
        apply.mockRejectedValue(new Error('unreadable native answer'));

        await expect(
            mirrorDeviceChainDelta({
                before: track([device('eq'), device('comp')]),
                after: track([device('eq'), device('comp'), device('knead')]),
            })
        ).rejects.toThrow('unreadable native answer');
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual(['eq', 'comp']);
    });

    /**
     * A plugin dropped onto a rolling track is the case. The pass in
     * flight was projected before the chain held it, so it describes no writes
     * for its parameters and the lane would do nothing until the next locate.
     * The re-read runs from where the engine stands rather than from the pass's
     * own entry, or the window it produces is behind the playhead.
     *
     * A built-in insert must not re-read: the engine stamps hosted plugin
     * parameters and nothing else's, so the new pass would describe the same
     * writes as the old one and cost a whole lookahead of admitted stamps.
     */
    it('re-reads the pass from the engine position when a hosted plugin joins the chain', async () => {
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 4.5,
        };
        apply.mockResolvedValue({ ...APPLIED, admittedBatch: 12 });
        const plugin = device('plug', { type: 'external-plugin', externalPluginId: 'clap:com.example.eq' });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), plugin]),
        });

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).toHaveBeenCalledWith({
            provenAfterBatch: 12,
            positionSeconds: 4.5,
        });
        expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).toHaveBeenCalledWith({
            positionSeconds: 4.5,
            loopWraps: 0,
        });
    });

    // A device type this session's registry has no native body for — never
    // `knead` or `fermenter`, both of which the engine builds a body for.
    it('leaves the pass in flight alone when the device that joined has no native body', async () => {
        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq'), device('comp'), device('flanger', { type: 'builtin-flanger' })]),
        });

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).not.toHaveBeenCalled();
        expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).not.toHaveBeenCalled();
    });

    /**
     * A Fermenter dropped onto a rolling chain is the built-in half of that case.
     * The engine stamps a native-bodied built-in's parameters exactly as it
     * stamps a hosted plugin's, and a body that sounds notes gives the strip
     * its native sink the moment it joins — so both passes were projected
     * against a chain that had neither, and both have to be re-read from
     * where the engine stands.
     */
    it('re-reads both passes when a built-in with a native body joins the chain', async () => {
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 4.5,
        };
        apply.mockResolvedValue({ ...APPLIED, admittedBatch: 12 });
        const ferm = device('ferm', { type: 'fermenter' });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([ferm, device('eq'), device('comp')]),
        });

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).toHaveBeenCalledWith({
            provenAfterBatch: 12,
            positionSeconds: 4.5,
        });
        expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).toHaveBeenCalledWith({
            positionSeconds: 4.5,
            loopWraps: 0,
        });
    });

    /**
     * Removing a plugin the pass still writes is the other half. The pass keeps
     * naming it, the engine refuses the whole `write-device-parameter` batch as
     * `unknown device`, and a whole-batch refusal advances no cursor — so every
     * strip's automation, not only this plugin's, freezes until a locate
     * re-arms.
     */
    it('re-reads the pass when the chain loses a device that pass still writes', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'plug']]]);
        passWritesParameterOf('plug');
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 2,
        };
        apply.mockResolvedValue({ ...APPLIED, admittedBatch: 21 });

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('plug')]),
            after: track([device('eq')]),
        });

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).toHaveBeenCalledWith({
            provenAfterBatch: 21,
            positionSeconds: 2,
        });
    });

    // The note pass names a hosted sink the way the automation pass names a
    // parameter: a removal it still targets would leave every MIDI pump batch
    // naming a device the graph refuses whole.
    it('re-reads the MIDI pass when the chain loses a device only that pass targets', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'plug']]]);
        nativeLiveMidiWriter.pass = midiPassTargeting('plug');
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 2,
        };
        try {
            await mirrorDeviceChainDelta({
                before: track([device('eq'), device('plug')]),
                after: track([device('eq')]),
            });

            expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).toHaveBeenCalledWith({
                positionSeconds: 2,
                loopWraps: 0,
            });
        } finally {
            nativeLiveMidiWriter.pass = null;
        }
    });

    it('leaves the MIDI pass alone when the chain loses another device on the track it targets', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'plug']]]);
        nativeLiveMidiWriter.pass = midiPassTargeting('plug');
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 2,
        };
        try {
            await mirrorDeviceChainDelta({
                before: track([device('eq'), device('plug')]),
                after: track([device('plug')]),
            });

            expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).not.toHaveBeenCalled();
        } finally {
            nativeLiveMidiWriter.pass = null;
        }
    });

    // Device ids are unique only within a track, so the pass's target is the
    // track and the device together.
    it('leaves the MIDI pass alone when another track loses a device carrying the id it targets', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([
            ['audio-1', ['plug']],
            ['audio-2', ['eq', 'plug']],
        ]);
        nativeLiveMidiWriter.pass = midiPassTargeting('plug');
        nativeEnginePlayheadFeed.reading = {
            ...stoppedEngineTransportPosition,
            running: true,
            playing: true,
            positionSeconds: 2,
        };
        try {
            await mirrorDeviceChainDelta({
                before: { ...track([device('eq'), device('plug')]), id: 'audio-2' },
                after: { ...track([device('eq')]), id: 'audio-2' },
            });

            expect(vi.mocked(rearmNativeLiveMidiWriterInPlace)).not.toHaveBeenCalled();
        } finally {
            nativeLiveMidiWriter.pass = null;
        }
    });

    // A device no lane drives is a device no pump can name, so removing it
    // cannot poison a batch — and re-arming for it would spend a whole
    // lookahead of admitted stamps on a projection that says the same thing.
    it('leaves the pass in flight alone when the device that left was one it never wrote', async () => {
        passWritesParameterOf('some-other-device');

        await mirrorDeviceChainDelta({
            before: track([device('eq'), device('comp')]),
            after: track([device('eq')]),
        });

        expect(vi.mocked(rearmNativeLiveAutomationWriterInPlace)).not.toHaveBeenCalled();
    });

    /**
     * An unload changes native strip state with no batch of its own, so
     * nothing here observes it directly — the session's record is exactly
     * what `recordNativeChainReleases` left it with. `proq` still sits in the
     * project chain (its device box was never removed; only its native
     * instance was retired), so the index below is counted against the chain
     * the engine actually holds, not against the project order that still
     * names a device the engine no longer does.
     */
    it('lands an insert after a device an unload released before the next held device', async () => {
        nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['comp', 'proq', 'limiter']]]);
        await recordNativeChainReleases([{ id: 'audio-1', deviceIds: ['comp', 'limiter'] }]);

        await mirrorDeviceChainDelta({
            before: track([device('comp'), device('proq'), device('limiter')]),
            after: track([device('comp'), device('proq'), device('knead'), device('limiter')]),
        });

        expect(sentCommands()).toEqual([
            { kind: 'insert-device', trackId: 'audio-1', device: device('knead'), index: 1 },
        ]);
    });

    /**
     * Picking another Levain instrument mid-take changes neither the device's
     * id nor its position, so a diff keyed by id sees no change to mirror on
     * its own — yet the engine's instance was built from the *old* bank and
     * holds no door to change which one it plays from. This is the one case
     * `swappedDevices` exists for.
     */
    describe('a held Levain device whose bank key changes (#4203)', () => {
        function bankKeyOf(deviceState: DeviceStateChunk | undefined): string | null {
            const bank = (deviceState as { data?: { bank?: string } } | undefined)?.data?.bank;
            return bank === undefined ? null : `levain:${bank}`;
        }

        const TRUMPET_STATE = { version: 1, data: { bank: 'trumpet' } } as unknown as DeviceStateChunk;
        const VIOLIN_STATE = { version: 1, data: { bank: 'violin' } } as unknown as DeviceStateChunk;

        function levain(deviceState: DeviceStateChunk): Device {
            return device('lev', { type: 'levain', deviceState });
        }

        beforeEach(() => {
            nativeLiveGraphSession.nativeChainByStripId = new Map([['audio-1', ['eq', 'lev', 'comp']]]);
            setAudioDeviceRuntimeSink({
                ...createNoopAudioDeviceRuntimeSink(),
                nativeSampleBankKey: ({ deviceType, deviceState }) =>
                    deviceType === 'levain' ? bankKeyOf(deviceState) : null,
            });
        });

        afterEach(() => {
            setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        });

        it('rebuilds the held instance in place, in front of and behind nothing else', async () => {
            await mirrorDeviceChainDelta({
                before: track([device('eq'), levain(TRUMPET_STATE), device('comp')]),
                after: track([device('eq'), levain(VIOLIN_STATE), device('comp')]),
            });

            expect(sentCommands()).toEqual([
                { kind: 'remove-device', trackId: 'audio-1', deviceId: 'lev' },
                {
                    kind: 'insert-device',
                    trackId: 'audio-1',
                    device: { ...levain(VIOLIN_STATE), sampleBankKey: 'levain:violin' },
                    index: 1,
                },
            ]);
        });

        it('names the swapped device in the deferred-change notice, should the batch decline', async () => {
            apply.mockResolvedValue({ acceptance: 'rejected', application: 'not-applied', reason: 'chain busy' });

            await mirrorDeviceChainDelta({
                before: track([device('eq'), levain(TRUMPET_STATE), device('comp')]),
                after: track([device('eq'), levain(VIOLIN_STATE), device('comp')]),
            });

            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"lev" on "Lead" takes effect on the next play: chain busy',
                'warning'
            );
        });

        it('sends nothing when the projected bank key is unchanged', async () => {
            const result = await mirrorDeviceChainDelta({
                before: track([device('eq'), levain(TRUMPET_STATE), device('comp')]),
                after: track([device('eq'), levain(TRUMPET_STATE), device('comp')]),
            });

            expect(result).toEqual({ outcome: 'skipped', reason: 'nothing to mirror' });
            expect(apply).not.toHaveBeenCalled();
        });

        it('sends nothing while the session is parked', async () => {
            nativeLiveGraphSession.rolling = false;

            const result = await mirrorDeviceChainDelta({
                before: track([device('eq'), levain(TRUMPET_STATE), device('comp')]),
                after: track([device('eq'), levain(VIOLIN_STATE), device('comp')]),
            });

            expect(result).toEqual({ outcome: 'skipped', reason: 'parked' });
            expect(apply).not.toHaveBeenCalled();
        });
    });
});
