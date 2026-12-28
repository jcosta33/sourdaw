/**
 * The native offline backend's own laws, against a scripted transport.
 *
 * Everything the backend does *between* the contract and the wire is pinned
 * here: material registered before the probe, the render-nothing mapping
 * probe naming the committed history through its session key (#2225),
 * refusal-with-rollback, the one refusal this backend owns rather than the
 * wire's, wire-fed reports, the interleaved-bytes round
 * trip, the line between a batch refusal, which resolves, and a seam
 * fault, which throws — and the linear-traffic law the session exists for.
 * What the wire's far side does with those payloads is the null test's
 * question, answered against the built addon.
 */
import { describe, expect, it, vi } from 'vitest';

import { type AudioGraphCommandBatch } from '../../../models/AudioGraphBackend';
import { createNativeOfflineGraphBackend, NATIVE_OFFLINE_BACKEND_ID } from '../createNativeOfflineGraphBackend';
import {
    type BeginGraphOfflineInput,
    type MapGraphBatchInput,
    type NativeGraphTransport,
    type NextGraphOfflineSectionInput,
    type RegisterTimelineSampleInput,
    type RenderGraphOfflineInput,
} from '../nativeGraphTransport';
import { NATIVE_OFFLINE_RENDER_MAX_FRAMES, NATIVE_OFFLINE_SECTION_FRAMES } from '../nativeOfflineRenderFrames';
import { nativeTimelineMaterialLeases } from '../nativeTimelineMaterialLeases';
import {
    claimedNativeSampleBankKeysByBackend,
    inFlightNativeSampleBankShipments,
    registeredNativeSampleBankKeys,
} from '../registeredNativeSampleBankKeys';
import { registerNativeSampleBanks } from '../registerNativeSampleBanks';

import { withNativeTimelineMaterialTransport } from './withNativeTimelineMaterialTransport';

const SAMPLE_RATE = 48_000;

function stereoBuffer(left: number[], right: number[]): AudioBuffer {
    const stub = {
        numberOfChannels: 2,
        length: left.length,
        sampleRate: SAMPLE_RATE,
        getChannelData: (channel: number) => new Float32Array(channel === 0 ? left : right),
    };
    // Structurally the slice of `AudioBuffer` this seam reads; the bridge cast
    // is named here once, exactly as the null-test harness names its own.
    return stub as unknown as AudioBuffer;
}

/** Interleaved stereo f32 LE bytes, as `render_graph_offline` answers them. */
function interleavedBytes(frames: number, fill: (frame: number, channel: 0 | 1) => number): Uint8Array {
    const bytes = new Uint8Array(frames * 8);
    const view = new DataView(bytes.buffer);
    for (let frame = 0; frame < frames; frame++) {
        view.setFloat32(frame * 8, fill(frame, 0), true);
        view.setFloat32(frame * 8 + 4, fill(frame, 1), true);
    }
    return bytes;
}

type ScriptedTransport = NativeGraphTransport & {
    registered: RegisterTimelineSampleInput[];
    renders: RenderGraphOfflineInput[];
    maps: MapGraphBatchInput[];
};

function scriptedTransport(options?: {
    /** Answer the wire's `rejected` result for a probe, by reason. */
    refuseMap?: (input: MapGraphBatchInput) => string | undefined;
    /** Script the wire's reports for an accepted probe. */
    reports?: (input: MapGraphBatchInput) => unknown;
    refuseRegistration?: string;
    onRegistration?: (input: RegisterTimelineSampleInput) => void;
}): ScriptedTransport {
    const registered: RegisterTimelineSampleInput[] = [];
    const renders: RenderGraphOfflineInput[] = [];
    const maps: MapGraphBatchInput[] = [];
    const transport: NativeGraphTransport = {
        async registerTimelineSample(input) {
            options?.onRegistration?.(input);
            if (options?.refuseRegistration !== undefined) {
                throw new Error(options.refuseRegistration);
            }
            registered.push(input);
            return { frames: input.pcm.byteLength / (4 * input.channels) };
        },
        async beginLevainBank() {
            throw new Error('the offline backend stages no levain bank (begin_levain_bank)');
        },
        async registerLevainSample() {
            throw new Error('the offline backend stages no levain bank (register_levain_sample)');
        },
        async commitLevainBank() {
            throw new Error('the offline backend stages no levain bank (commit_levain_bank)');
        },
        async releaseLevainBank() {
            throw new Error('the offline backend stages no levain bank (release_levain_bank)');
        },
        async renderGraphOffline(input) {
            renders.push(input);
            return interleavedBytes(input.frames, (frame, channel) => (channel === 0 ? frame : -frame));
        },
        async beginGraphOffline() {
            throw new Error('the scripted spec uses the sectioned transport for sectioned renders');
        },
        async nextGraphOfflineSection() {
            throw new Error('the scripted spec uses the sectioned transport for sectioned renders');
        },
        async mapGraphBatch(input) {
            const refusal = options?.refuseMap?.(input);
            if (refusal !== undefined) {
                // A batch refusal is the wire's `rejected` result, never a
                // thrown transport error — the addon's one failure vocabulary.
                return { acceptance: 'rejected', application: 'not-applied', reason: refusal };
            }
            maps.push(input);
            return {
                acceptance: 'accepted',
                application: 'applied',
                ...(input.batch.correlation !== undefined ? { correlation: input.batch.correlation } : {}),
                reports: options?.reports?.(input) ?? [],
            };
        },
        applyGraphCommands: vi.fn(async () => ({ acceptance: 'accepted' })),
    };
    return { ...withNativeTimelineMaterialTransport(transport), registered, renders, maps };
}

type StreamingTransport = NativeGraphTransport & {
    begins: BeginGraphOfflineInput[];
    pulls: NextGraphOfflineSectionInput[];
    cancels: string[];
    renders: RenderGraphOfflineInput[];
};

/** A native host whose sectioned render answers scripted sections. */
function streamingTransport(options: {
    reply: (begin: BeginGraphOfflineInput, index: number) => Uint8Array;
    oneShot?: (input: RenderGraphOfflineInput) => Promise<Uint8Array>;
}): StreamingTransport {
    const begins: BeginGraphOfflineInput[] = [];
    const pulls: NextGraphOfflineSectionInput[] = [];
    const cancels: string[] = [];
    const renders: RenderGraphOfflineInput[] = [];
    const transport: NativeGraphTransport = {
        registerTimelineSample: () => Promise.resolve(),
        beginLevainBank: () => Promise.reject(new Error('the streaming spec stages no levain bank')),
        registerLevainSample: () => Promise.reject(new Error('the streaming spec stages no levain bank')),
        commitLevainBank: () => Promise.reject(new Error('the streaming spec stages no levain bank')),
        releaseLevainBank: () => Promise.reject(new Error('the streaming spec stages no levain bank')),
        applyGraphCommands: () => Promise.reject(new Error('the streaming spec never starts the live engine')),
        mapGraphBatch: () => Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] }),
        renderGraphOffline: (input) => {
            renders.push(input);
            if (options.oneShot) {
                return options.oneShot(input);
            }
            return Promise.reject(new Error('the streaming spec must not use the one-shot reply'));
        },
        beginGraphOffline: (input) => {
            begins.push(input);
            return Promise.resolve({ frames: input.frames });
        },
        nextGraphOfflineSection: (input) => {
            const index = pulls.length;
            pulls.push(input);
            try {
                return Promise.resolve(options.reply(begins.at(-1)!, index));
            } catch (error) {
                if (error instanceof Error) {
                    return Promise.reject(error);
                }
                return Promise.reject(new Error(String(error)));
            }
        },
        cancelGraphOfflineRender: (renderId) => {
            cancels.push(renderId);
            return Promise.resolve();
        },
    };
    return { ...withNativeTimelineMaterialTransport(transport), begins, pulls, cancels, renders };
}

function clipCommand(sourceId: string, buffer?: AudioBuffer) {
    if (buffer) {
        nativeTimelineMaterialLeases.ownSnapshot(sourceId, buffer);
    }
    return {
        kind: 'schedule-clip',
        playback: {
            trackId: 'track-1',
            source: buffer ? { sourceId, buffer } : { sourceId },
            startTime: 0,
            sourceOffsetSeconds: 0,
            durationSeconds: 0.25,
            playbackRate: 1,
            gain: 1,
            fade: { microFadeSeconds: 0 },
        },
    } as const;
}

const TRACK_STRIP = {
    kind: 'create-track-strip',
    trackId: 'track-1',
    name: 'Track',
    state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
    devices: [],
    honorMuted: true,
    contributesAudio: true,
} as const;

describe('createNativeOfflineGraphBackend', () => {
    it('names itself for parity reports', () => {
        expect(NATIVE_OFFLINE_BACKEND_ID).toBe('native/offline');
        expect(
            createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport: scriptedTransport() }).backendId
        ).toBe('native/offline');
    });

    it('registers buffered material once, little-endian interleaved, before probing the batch', async () => {
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
        const buffer = stereoBuffer([0.5, -1], [0.25, 1]);

        const first = await backend.apply({
            schemaVersion: 1,
            commands: [TRACK_STRIP, clipCommand('take-1', buffer)],
        });
        const second = await backend.apply({ schemaVersion: 1, commands: [clipCommand('take-1', buffer)] });

        expect(first.application).toBe('applied');
        expect(second.application).toBe('applied');
        // Once: the id names the decoded identity, and the pool holds it now.
        expect(transport.registered).toHaveLength(1);
        const registration = transport.registered[0]!;
        expect(registration.sampleId).toBe('take-1');
        expect(registration.sampleRate).toBe(SAMPLE_RATE);
        expect(registration.channels).toBe(2);
        const view = new DataView(registration.pcm.buffer, registration.pcm.byteOffset);
        expect(view.getFloat32(0, true)).toBe(0.5);
        expect(view.getFloat32(4, true)).toBe(0.25);
        expect(view.getFloat32(8, true)).toBe(-1);
        expect(view.getFloat32(12, true)).toBe(1);
        // Both applies probed with nothing rendered: the committed history is
        // named by the session key's revision, the incoming batch alone rides
        // as the batch — the split that scopes reports and refusal indices to
        // this apply, without the history re-crossing the wire.
        expect(transport.renders).toHaveLength(0);
        expect(transport.maps.map((probe) => probe.prior.length)).toEqual([0, 0]);
        expect(transport.maps.map((probe) => probe.session?.revision)).toEqual([0, 2]);
        expect(transport.maps.map((probe) => probe.batch.commands.length)).toEqual([2, 1]);
        expect(transport.maps[1]!.sampleRate).toBe(SAMPLE_RATE);
    });

    it('refuses identity-only material without a captured version before mapping', async () => {
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [TRACK_STRIP, clipCommand('registered-elsewhere')],
        });

        expect(result).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expect.stringContaining('exact decoded material'),
        });
        expect(transport.maps).toHaveLength(0);
        expect(transport.registered).toHaveLength(0);
    });

    it('rejects with the native refusal reason and rolls the batch back whole', async () => {
        const transport = scriptedTransport({
            refuseMap: (input) =>
                input.batch.commands.some((command) => command.kind === 'schedule-clip' && command.playback.gain < 0)
                    ? 'commands[0]: schedule-clip: clip gain is negative'
                    : undefined,
        });
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });

        await backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] });
        const refused = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    ...clipCommand('take-1', stereoBuffer([0], [0])),
                    playback: { ...clipCommand('take-1').playback, gain: -1 },
                },
            ],
        });

        // The wire's `rejected` result surfaces as this backend's own
        // rejection, reason verbatim.
        expect(refused).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Native clip source "take-1" needs its exact decoded material',
        });
        // Rollback: the refused command never enters a later wire batch.
        await backend.render(4);
        const rendered = transport.renders.at(-1)!;
        expect(rendered.frames).toBe(4);
        expect(rendered.batch.commands).toHaveLength(1);
        expect(rendered.batch.commands[0]!.kind).toBe('create-track-strip');

        // Refusal releases only the new lease. On the next prepare, the
        // authoritative native receipt may reuse its still-cached exact PCM;
        // the rejected command itself must remain outside accepted history.
        const material = stereoBuffer([0], [0]);
        const refusedWithMaterial = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    ...clipCommand('take-2', material),
                    playback: { ...clipCommand('take-2', material).playback, gain: -1 },
                },
            ],
        });
        expect(refusedWithMaterial.application).toBe('not-applied');
        expect(transport.registered).toHaveLength(1);
        const retried = await backend.apply({ schemaVersion: 1, commands: [clipCommand('take-2', material)] });
        expect(retried.application).toBe('applied');
        expect(transport.registered).toHaveLength(1);
    });

    it('refuses a zero-frame material descriptor before upload or mapping', async () => {
        const transport = scriptedTransport();
        const upload = vi.fn(transport.registerTimelineMaterial);
        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: { ...transport, registerTimelineMaterial: upload },
        });

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [clipCommand('take-1', stereoBuffer([], []))],
        });

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Invalid material descriptor',
        });
        expect(upload).not.toHaveBeenCalled();
        expect(transport.registered).toEqual([]);
        expect(transport.maps).toEqual([]);
        expect(transport.renders).toEqual([]);
    });

    it('rejects when valid material reaches a refused registration', async () => {
        const registration = vi.fn<(input: RegisterTimelineSampleInput) => void>();
        const transport = scriptedTransport({
            refuseRegistration: 'PCM payload holds zero frames',
            onRegistration: registration,
        });
        const upload = vi.fn(transport.registerTimelineMaterial);
        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: { ...transport, registerTimelineMaterial: upload },
        });

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [clipCommand('take-1', stereoBuffer([0.25], [-0.25]))],
        });

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'register_timeline_material "take-1": PCM payload holds zero frames',
        });
        expect(upload).toHaveBeenCalledOnce();
        expect(registration).toHaveBeenCalledOnce();
        expect(registration).toHaveBeenCalledWith({
            sampleId: 'take-1',
            sampleRate: SAMPLE_RATE,
            channels: 2,
            pcm: interleavedBytes(1, (_frame, channel) => {
                if (channel === 0) {
                    return 0.25;
                }
                return -0.25;
            }),
        });
        expect(transport.maps).toEqual([]);
        expect(transport.renders).toEqual([]);
    });

    it('refuses a batch carrying the monitor gate before any of it crosses the wire', async () => {
        // The native mapper accepts `set-monitor-shadow` because the live path
        // needs it, so a bounce that forwarded it would accept-and-ignore a
        // command the contract says a backend with no monitor must refuse.
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });

        const refused = await backend.apply({
            schemaVersion: 1,
            commands: [
                TRACK_STRIP,
                { kind: 'set-monitor-shadow', shadowed: true },
                clipCommand('take-1', stereoBuffer([0.5], [0.5])),
            ],
        });

        expect(refused).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'native/offline cannot apply "set-monitor-shadow": an offline render has no monitor to shadow: its output is the file, not a speaker',
        });
        // Whole: the strip beside it never mapped, and the clip's material
        // never reached the pool — the refusal precedes both.
        expect(transport.maps).toHaveLength(0);
        expect(transport.registered).toHaveLength(0);

        // And the guard names one kind rather than closing the backend: the
        // same commands without the gate still apply.
        const accepted = await backend.apply({
            schemaVersion: 1,
            commands: [TRACK_STRIP, clipCommand('take-1', stereoBuffer([0.5], [0.5]))],
        });

        expect(accepted.application).toBe('applied');
        expect(transport.maps).toHaveLength(1);
        expect(transport.maps[0]!.batch.commands.map((command) => command.kind)).toEqual([
            'create-track-strip',
            'schedule-clip',
        ]);
    });

    it('hands back the reports the wire answered and keeps the revision counter its own', async () => {
        // Reports a TS-side derivation could never produce — a chain the
        // *prior* built plus this batch's edit — prove the reports are read
        // off the wire, not restated from the incoming commands.
        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: scriptedTransport({
                reports: (input) =>
                    input.session?.revision === 0
                        ? [{ kind: 'track', id: 'track-1', deviceIds: [] }]
                        : [{ kind: 'track', id: 'track-1', deviceIds: ['dev-prior', 'dev-new'] }],
            }),
        });

        await backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] });
        const result = await backend.apply({
            schemaVersion: 1,
            correlation: { appRevision: 2, projectRevision: 'rev-4' },
            commands: [
                {
                    kind: 'insert-device',
                    trackId: 'track-1',
                    index: 1,
                    device: {
                        id: 'dev-new',
                        name: 'Knead',
                        type: 'Knead',
                        bypassed: false,
                        parameterValues: {},
                    },
                },
            ],
        });

        expect(result).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            correlation: { appRevision: 2, projectRevision: 'rev-4' },
            // The mapping wire carries no runtimeRevision — a mapping has no
            // runtime — so the counter here is this backend's own, advancing
            // once per accepted batch.
            runtimeRevision: 2,
            reports: [{ kind: 'track', id: 'track-1', deviceIds: ['dev-prior', 'dev-new'] }],
        });
    });

    it('crosses each probe under the applied batch correlation, absent when the batch carries none', async () => {
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });

        await backend.apply({
            schemaVersion: 1,
            correlation: { appRevision: 1, projectRevision: 'rev-1' },
            commands: [TRACK_STRIP],
        });
        await backend.apply({ schemaVersion: 1, commands: [] });
        await backend.apply({
            schemaVersion: 1,
            correlation: { appRevision: 2, projectRevision: 'rev-2' },
            commands: [],
        });
        await backend.render(2);

        // A batch's own correlation crosses on its own probe.
        expect(transport.maps[0]!.batch.correlation).toEqual({ appRevision: 1, projectRevision: 'rev-1' });
        // A correlation-free batch crosses with no correlation key at all,
        // even immediately after a correlated batch was accepted — absence is
        // meaningful (`serializeAudioGraphCommandBatch`'s law: an absent
        // correlation is "not correlated" and must not trip the native side's
        // validation), so nothing may stick from a predecessor.
        expect('correlation' in transport.maps[1]!.batch).toBe(false);
        // And a later correlated batch crosses under its own key, not rev-1.
        expect(transport.maps[2]!.batch.correlation).toEqual({ appRevision: 2, projectRevision: 'rev-2' });
        // The render applies no batch and carries none.
        expect(transport.renders).toHaveLength(1);
        expect('correlation' in transport.renders[0]!.batch).toBe(false);
    });

    it('renders the accumulated batch and hands back the planar pair', async () => {
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
        await backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] });

        const { left, right } = await backend.render(3);

        expect([...left]).toEqual([0, 1, 2]);
        expect([...right]).toEqual([-0, -1, -2]);
        expect(transport.renders.at(-1)).toMatchObject({ frames: 3, sampleRate: SAMPLE_RATE });
        // The render batch is the committed commands — mapping probes never
        // rendered them.
        expect(transport.renders.at(-1)!.batch.commands).toHaveLength(1);
    });

    it('throws a prior-fault transport error instead of blaming the incoming batch', async () => {
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: {
                ...transport,
                async mapGraphBatch() {
                    throw new Error('previously applied commands no longer map: duplicate track id "track-1"');
                },
            },
        });

        // The prefix is the wire's fault marker: the already-accepted commands
        // failed to replay, so this is a broken seam, not a refusal of the
        // batch the caller just sent.
        await expect(backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] })).rejects.toThrow(
            'previously applied commands no longer map'
        );
    });

    it('throws on wire shapes the mapping result vocabulary does not contain', async () => {
        const transport = scriptedTransport();
        const unknownOutcome = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: {
                ...transport,
                async mapGraphBatch() {
                    return { acceptance: 'accepted', application: 'needs-reconcile' };
                },
            },
        });
        await expect(unknownOutcome.apply({ schemaVersion: 1, commands: [TRACK_STRIP] })).rejects.toThrow(
            'map_graph_batch answered an unknown outcome'
        );

        const malformedReports = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport: scriptedTransport({
                reports: () => [{ kind: 'track', id: 'track-1', deviceIds: 'dev-1' }],
            }),
        });
        await expect(malformedReports.apply({ schemaVersion: 1, commands: [TRACK_STRIP] })).rejects.toThrow(
            'map_graph_batch answered a malformed strip report'
        );
    });

    it('crosses the wire linearly over many applies: the history rides as a session, never as prior', async () => {
        // The law the mapping session exists for (#2225): the stateless probe
        // re-sent the whole committed history every apply, so N accepted
        // batches crossed O(N²) commands in total — N(N−1)/2 = 496 prior
        // commands for the 32 applies below. With the session the history is
        // named, not resent: total prior traffic stays zero
        // however long the render runs, while the render itself still
        // carries every committed command exactly once.
        const transport = scriptedTransport();
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
        const applies = 32;

        await backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] });
        for (let index = 1; index < applies; index++) {
            const applied = await backend.apply({
                schemaVersion: 1,
                commands: [
                    {
                        kind: 'write-parameter',
                        target: { kind: 'track-fader', trackId: 'track-1' },
                        write: { shape: 'step', value: index / applies, time: index / SAMPLE_RATE },
                    },
                ],
            });
            expect(applied.application).toBe('applied');
        }

        const totalPriorCommands = transport.maps.reduce((total, probe) => total + probe.prior.length, 0);
        expect(transport.maps).toHaveLength(applies);
        expect(totalPriorCommands).toBe(0);
        // One session, monotone revisions — the committed count each probe
        // claims, which is what makes the empty prior sound.
        expect(new Set(transport.maps.map((probe) => probe.session?.sessionId)).size).toBe(1);
        expect(transport.maps.map((probe) => probe.session?.revision)).toEqual(
            Array.from({ length: applies }, (_, index) => index)
        );
        // The render is the one place the whole history crosses, once.
        await backend.render(4);
        expect(transport.renders[0]!.batch.commands).toHaveLength(applies);
    });

    it('recovers from an evicted session by resending the full prior exactly once, under the same key', async () => {
        // Scripted eviction: the native side "lost" the session before the
        // third apply, as an LRU eviction or an addon restart would. The
        // fault opens with the seam's session prefix, and the backend's
        // recovery is one re-establishing probe carrying the full committed
        // history — after which traffic is linear again.
        let faultOnce = true;
        const maps: MapGraphBatchInput[] = [];
        const base = scriptedTransport();
        const transport: NativeGraphTransport = {
            ...base,
            async mapGraphBatch(input) {
                if (faultOnce && (input.session?.revision ?? 0) === 2 && input.prior.length === 0) {
                    faultOnce = false;
                    throw new Error("mapping session unknown: 'offline-x' is not held at revision 2");
                }
                maps.push(input);
                return { acceptance: 'accepted', application: 'applied', reports: [] };
            },
        };
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });

        await backend.apply({ schemaVersion: 1, commands: [TRACK_STRIP] });
        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 'track-1' },
                    write: { shape: 'step', value: 0.25, time: 0.125 },
                },
            ],
        });
        const recovered = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 'track-1' },
                    write: { shape: 'step', value: 0.5, time: 0.25 },
                },
            ],
        });

        expect(recovered.application).toBe('applied');
        // The recovery probe carried the whole committed history under the
        // same session key, so the far side can hold it again.
        const recovery = maps.at(-1)!;
        expect(recovery.prior.map((command) => command.kind)).toEqual(['create-track-strip', 'write-parameter']);
        expect(recovery.session?.revision).toBe(2);
        expect(recovery.session?.sessionId).toBe(maps[0]!.session?.sessionId);
    });

    it('names a fresh session per backend, so two renders can never resume each other', () => {
        const first = scriptedTransport();
        const second = scriptedTransport();
        const backendA = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport: first });
        const backendB = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport: second });

        return Promise.all([
            backendA.apply({ schemaVersion: 1, commands: [] }),
            backendB.apply({ schemaVersion: 1, commands: [] }),
        ]).then(() => {
            expect(first.maps[0]!.session?.sessionId).toBeDefined();
            expect(first.maps[0]!.session?.sessionId).not.toBe(second.maps[0]!.session?.sessionId);
        });
    });

    it('refuses a schema version it does not speak, and everything after dispose', async () => {
        const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport: scriptedTransport() });

        // The wire mirror speaks schema 1; a batch from a newer vocabulary is
        // refused before serialization rather than misread on the far side.
        // The cast exists because the type system already forbids this shape —
        // the runtime guard is for payloads that never went through it.
        const wrongSchema = await backend.apply({
            schemaVersion: 2,
            commands: [],
        } as unknown as AudioGraphCommandBatch);
        expect(wrongSchema.acceptance).toBe('rejected');

        backend.dispose();
        backend.dispose();
        const afterDispose = await backend.apply({ schemaVersion: 1, commands: [] });
        expect(afterDispose).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'backend disposed',
        });
        await expect(backend.render(1)).rejects.toThrow('native offline backend disposed');
    });

    // A bounce of a carried Levain strip must sound the instrument, and
    // `map_device` refuses the device until its bank is committed — so the
    // stage is not merely present, it is before the probe. Clip material still
    // goes first: the two orderings are one rule, material before mapping.
    it('commits a device bank after clip material and before the mapping probe', async () => {
        const calls: string[] = [];
        const scripted = scriptedTransport();
        const transport: NativeGraphTransport = {
            ...scripted,
            async registerTimelineMaterial(input) {
                calls.push('register_timeline_sample');
                if (!scripted.registerTimelineMaterial) {
                    throw new Error('missing fenced test transport');
                }
                return scripted.registerTimelineMaterial(input);
            },
            async beginLevainBank() {
                calls.push('begin_levain_bank');
                return null;
            },
            async registerLevainSample() {
                calls.push('register_levain_sample');
                return null;
            },
            async commitLevainBank() {
                calls.push('commit_levain_bank');
                return null;
            },
            async mapGraphBatch(input) {
                calls.push('map_graph_batch');
                return scripted.mapGraphBatch(input);
            },
        };

        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport,
            acquireNativeSampleBank: () =>
                Promise.resolve({
                    bank: {
                        instrumentId: 'violin-1',
                        numArticulations: 1,
                        numMics: 1,
                        zones: [],
                        legatoTransitions: [],
                        samples: [
                            {
                                sampleId: '0',
                                sampleRate: SAMPLE_RATE,
                                channels: 1,
                                frameCount: 1,
                                pcm: new Uint8Array([1, 2, 3, 4]),
                            },
                        ],
                    },
                    release: vi.fn(),
                }),
        });

        const applied = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    ...TRACK_STRIP,
                    devices: [
                        {
                            id: 'device-a',
                            name: 'Levain',
                            type: 'levain',
                            bypassed: false,
                            parameterValues: {},
                            sampleBankKey: 'levain:viola',
                        },
                    ],
                },
                clipCommand('source-a', stereoBuffer([0.5], [-0.5])),
            ],
        });

        expect(applied.application).toBe('applied');
        expect(calls).toEqual([
            'register_timeline_sample',
            'begin_levain_bank',
            'register_levain_sample',
            'commit_levain_bank',
            'map_graph_batch',
        ]);
    });

    // Dispose drops this bounce's own claim (#4203): it sends no further
    // batch, so a bank it alone named must not go on shielding it from a
    // replacement elsewhere. The bank itself is not released by dispose —
    // only a later `replaceTopology` batch reclaims from the process-wide
    // store, exactly as it would for any other backend that stopped naming a
    // key.
    it('lets a live replaceTopology reclaim a disposed session bank once nothing else claims it', async () => {
        registeredNativeSampleBankKeys.clear();
        inFlightNativeSampleBankShipments.clear();
        claimedNativeSampleBankKeysByBackend.clear();

        const scripted = scriptedTransport();
        const releases: string[] = [];
        const transport: NativeGraphTransport = {
            ...scripted,
            async beginLevainBank() {
                return null;
            },
            async registerLevainSample() {
                return null;
            },
            async commitLevainBank() {
                return null;
            },
            async releaseLevainBank(input) {
                releases.push(input.bankKey);
                return null;
            },
        };

        const backend = createNativeOfflineGraphBackend({
            sampleRate: SAMPLE_RATE,
            transport,
            acquireNativeSampleBank: () =>
                Promise.resolve({
                    bank: {
                        instrumentId: 'trombone-1',
                        numArticulations: 1,
                        numMics: 1,
                        zones: [],
                        legatoTransitions: [],
                        samples: [
                            {
                                sampleId: '0',
                                sampleRate: SAMPLE_RATE,
                                channels: 1,
                                frameCount: 1,
                                pcm: new Uint8Array([1, 2]),
                            },
                        ],
                    },
                    release: vi.fn(),
                }),
        });

        const applied = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    ...TRACK_STRIP,
                    devices: [
                        {
                            id: 'device-a',
                            name: 'Levain',
                            type: 'levain',
                            bypassed: false,
                            parameterValues: {},
                            sampleBankKey: 'levain:trombone',
                        },
                    ],
                },
            ],
        });
        expect(applied.application).toBe('applied');
        expect(registeredNativeSampleBankKeys.has('levain:trombone')).toBe(true);

        backend.dispose();

        // A different backend's replaceTopology, naming other banks entirely,
        // must reclaim what the disposed session used to name — its claim is
        // gone, and no one else ever spoke for `levain:trombone`.
        await registerNativeSampleBanks({
            transport,
            commands: [
                {
                    ...TRACK_STRIP,
                    trackId: 'track-2',
                    devices: [
                        {
                            id: 'device-b',
                            name: 'Levain',
                            type: 'levain',
                            bypassed: false,
                            parameterValues: {},
                            sampleBankKey: 'levain:tuba',
                        },
                    ],
                },
            ],
            acquire: () =>
                Promise.resolve({
                    bank: {
                        instrumentId: 'tuba-1',
                        numArticulations: 1,
                        numMics: 1,
                        zones: [],
                        legatoTransitions: [],
                        samples: [
                            {
                                sampleId: '0',
                                sampleRate: SAMPLE_RATE,
                                channels: 1,
                                frameCount: 1,
                                pcm: new Uint8Array([1, 2]),
                            },
                        ],
                    },
                    release: vi.fn(),
                }),
            replaceTopology: true,
            backendId: 'other-backend',
        });

        expect(releases).toContain('levain:trombone');
        expect(registeredNativeSampleBankKeys.has('levain:trombone')).toBe(false);
    });

    describe('the sectioned render', () => {
        it('streams past the one-shot bound straight into the destination', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 8;
                    const count = Math.min(8, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 10,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(25);
            const right = new Float32Array(25);

            await backend.renderInto({ frameCount: 25, left, right }, 25);

            expect(transport.renders).toHaveLength(0);
            expect(transport.begins).toHaveLength(1);
            expect(transport.begins[0]).toMatchObject({ frames: 25, sampleRate: SAMPLE_RATE });
            expect(transport.pulls).toHaveLength(4);
            expect(transport.pulls.map((pull) => pull.renderId)).toEqual([
                transport.begins[0]!.renderId,
                transport.begins[0]!.renderId,
                transport.begins[0]!.renderId,
                transport.begins[0]!.renderId,
            ]);
            expect([...left]).toEqual(Array.from({ length: 25 }, (_unused, frame) => frame));
            expect([...right]).toEqual(Array.from({ length: 25 }, (_unused, frame) => frame + 1_000));
            expect(transport.cancels).toEqual([]);
        });

        it('crops a selection window while discarding history and tail in bounded sections', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 8;
                    const count = Math.min(8, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 10,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(20);
            const right = new Float32Array(20);

            await backend.renderInto({ frameCount: 12, left, right }, 30, { cropStartFrame: 9 });

            expect(transport.begins[0]).toMatchObject({ frames: 30 });
            expect(transport.pulls).toHaveLength(4);
            expect([...left.subarray(0, 12)]).toEqual(Array.from({ length: 12 }, (_unused, frame) => frame + 9));
            expect([...right.subarray(0, 12)]).toEqual(Array.from({ length: 12 }, (_unused, frame) => frame + 1_009));
            // The destination's tail is not a staging area: only the output
            // window is written.
            expect([...left.subarray(12)]).toEqual(Array.from({ length: 8 }, () => 0));
            expect([...right.subarray(12)]).toEqual(Array.from({ length: 8 }, () => 0));
            expect(transport.cancels).toEqual([]);
        });

        it('uses the one-shot command for a programme of exactly one section', async () => {
            const result = interleavedBytes(NATIVE_OFFLINE_SECTION_FRAMES, (frame, channel) =>
                channel === 0 ? frame : -frame
            );
            const transport = streamingTransport({
                reply: () => new Uint8Array(0),
                oneShot: () => Promise.resolve(result),
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(NATIVE_OFFLINE_SECTION_FRAMES);
            const right = new Float32Array(NATIVE_OFFLINE_SECTION_FRAMES);

            await backend.renderInto(
                { frameCount: NATIVE_OFFLINE_SECTION_FRAMES, left, right },
                NATIVE_OFFLINE_SECTION_FRAMES
            );

            expect(transport.renders).toHaveLength(1);
            expect(transport.begins).toEqual([]);
            expect(transport.pulls).toEqual([]);
            expect(left[0]).toBe(0);
            expect(left[NATIVE_OFFLINE_SECTION_FRAMES - 1]).toBe(NATIVE_OFFLINE_SECTION_FRAMES - 1);
            expect(right[NATIVE_OFFLINE_SECTION_FRAMES - 1]).toBe(-(NATIVE_OFFLINE_SECTION_FRAMES - 1));
        });

        it('uses a sectioned session at exactly one section when the render prints its compensation head', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 4;
                    const count = Math.min(4, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const frames = NATIVE_OFFLINE_SECTION_FRAMES;
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);

            await backend.renderInto({ frameCount: frames, left, right }, frames, {
                printsCompensationHead: true,
            });

            expect(transport.renders).toEqual([]);
            expect(transport.begins).toHaveLength(1);
            expect(transport.begins[0]).toMatchObject({ frames, printsCompensationHead: true });
            expect(transport.pulls).toHaveLength(Math.ceil(frames / 4));
            expect(left[frames - 1]).toBe(frames - 1);
            expect(right[frames - 1]).toBe(frames - 1 + 1_000);
        });

        it('uses a sectioned session for a programme one frame past one section', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * NATIVE_OFFLINE_SECTION_FRAMES;
                    const count = Math.min(NATIVE_OFFLINE_SECTION_FRAMES, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const frames = NATIVE_OFFLINE_SECTION_FRAMES + 1;
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);

            await backend.renderInto({ frameCount: frames, left, right }, frames);

            expect(transport.renders).toEqual([]);
            expect(transport.begins).toHaveLength(1);
            expect(transport.begins[0]).toMatchObject({ frames });
            expect(transport.pulls).toHaveLength(2);
            expect(left[frames - 1]).toBe(frames - 1);
            expect(right[frames - 1]).toBe(frames - 1 + 1_000);
        });

        it('lets a test lower the one-shot cutoff below the shipped one section', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 4;
                    const count = Math.min(4, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 10,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const frames = 11;
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);

            await backend.renderInto({ frameCount: frames, left, right }, frames);

            expect(transport.renders).toEqual([]);
            expect(transport.begins).toHaveLength(1);
            expect(transport.pulls).toHaveLength(3);
            expect(left[frames - 1]).toBe(frames - 1);
            expect(right[frames - 1]).toBe(frames - 1 + 1_000);
        });

        it('keeps Float32Array scratch within one section for one-shot at the cutoff and a long cropped sectioned render', async () => {
            const section = NATIVE_OFFLINE_SECTION_FRAMES;
            const oneShotReply = interleavedBytes(section, (frame, channel) => (channel === 0 ? frame : -frame));
            const oneShotTransport = streamingTransport({
                reply: () => new Uint8Array(0),
                oneShot: () => Promise.resolve(oneShotReply),
            });
            const oneShotBackend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport: oneShotTransport,
            });
            await oneShotBackend.apply({ schemaVersion: 1, commands: [] });
            const oneShotLeft = new Float32Array(section);
            const oneShotRight = new Float32Array(section);

            const frames = section * 2 + 17;
            const longTransport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * section;
                    const count = Math.min(section, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 1_000));
                },
            });
            const longBackend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport: longTransport,
            });
            await longBackend.apply({ schemaVersion: 1, commands: [] });
            const cropStart = section + 123;
            const targetFrames = 64;
            const longLeft = new Float32Array(targetFrames);
            const longRight = new Float32Array(targetFrames);

            const OriginalFloat32Array = globalThis.Float32Array;
            const allocations: number[] = [];
            class ObservedFloat32Array extends OriginalFloat32Array {
                constructor(
                    ...args: [number] | [ArrayLike<number> | ArrayBufferLike] | [ArrayBufferLike, number?, number?]
                ) {
                    super(...(args as [number]));
                    if (typeof args[0] === 'number') {
                        allocations.push(args[0]);
                    }
                }
            }
            vi.stubGlobal('Float32Array', ObservedFloat32Array);
            try {
                await oneShotBackend.renderInto(
                    { frameCount: section, left: oneShotLeft, right: oneShotRight },
                    section
                );
                expect(allocations.length).toBeGreaterThan(0);
                expect(Math.max(...allocations)).toBe(section);
                expect(allocations.every((length) => length <= section)).toBe(true);
                expect(allocations).not.toContain(section + 1);

                allocations.length = 0;
                await longBackend.renderInto({ frameCount: targetFrames, left: longLeft, right: longRight }, frames, {
                    cropStartFrame: cropStart,
                });
                expect(allocations.length).toBeGreaterThan(0);
                expect(Math.max(...allocations)).toBe(section);
                expect(allocations.every((length) => length <= section)).toBe(true);
                expect(allocations).not.toContain(frames);
                expect(longLeft[0]).toBe(cropStart);
                expect(longRight[0]).toBe(cropStart + 1_000);
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('retries a one-shot head-past-ceiling refusal through the sectioned commands', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 3;
                    const count = Math.min(3, begin.frames - offset);
                    return interleavedBytes(count, (frame, channel) => offset + frame + (channel === 0 ? 0 : 10));
                },
                oneShot: () =>
                    Promise.reject(
                        new Error(
                            'Error invoking remote method "sourdaw:invoke:render_graph_offline": ' +
                                'offline-render-head-past-ceiling: frame count 6 plus a 512-frame head ' +
                                'exceeds the offline render ceiling'
                        )
                    ),
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(6);
            const right = new Float32Array(6);

            await backend.renderInto({ frameCount: 6, left, right }, 6);

            expect(transport.renders).toHaveLength(1);
            expect(transport.begins).toHaveLength(1);
            expect(transport.begins[0]!.renderId).not.toBe(transport.renders[0]!.renderId);
            expect(transport.pulls).toHaveLength(2);
            expect([...left]).toEqual([0, 1, 2, 3, 4, 5]);
            expect([...right]).toEqual([10, 11, 12, 13, 14, 15]);
            expect(transport.cancels).toEqual([]);
        });

        it.each([44_100, 48_000, 96_000])('streams at %i Hz into the destination', async (sampleRate) => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 3;
                    const count = Math.min(3, begin.frames - offset);
                    return interleavedBytes(count, (frame) => offset + frame);
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate,
                transport,
                oneShotFrameLimit: 2,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(5);
            const right = new Float32Array(5);

            await backend.renderInto({ frameCount: 5, left, right }, 5);

            expect(transport.begins[0]!.sampleRate).toBe(sampleRate);
            expect([...left]).toEqual([0, 1, 2, 3, 4]);
        });

        it('renders a selection window ending after ten minutes in bounded sections', async () => {
            const frames = NATIVE_OFFLINE_RENDER_MAX_FRAMES + 1;
            const selectionStart = frames - 100;
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * NATIVE_OFFLINE_SECTION_FRAMES;
                    const count = Math.min(NATIVE_OFFLINE_SECTION_FRAMES, begin.frames - offset);
                    const bytes = new Uint8Array(count * 8);
                    if (offset + count === begin.frames) {
                        new DataView(bytes.buffer).setFloat32((count - 1) * 8, 0.5, true);
                    }
                    return bytes;
                },
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(100);
            const right = new Float32Array(100);

            await backend.renderInto({ frameCount: 100, left, right }, frames, { cropStartFrame: selectionStart });

            expect(transport.renders).toHaveLength(0);
            expect(transport.begins[0]!.frames).toBe(frames);
            expect(transport.pulls).toHaveLength(Math.ceil(frames / NATIVE_OFFLINE_SECTION_FRAMES));
            expect(left[99]).toBe(0.5);
            expect(left[98]).toBe(0);
            expect(right[99]).toBe(0);
        });

        it('releases a sectioned render when a section pull fails', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    if (index === 1) {
                        throw new Error('the section pull failed');
                    }
                    return interleavedBytes(Math.min(4, begin.frames), () => 0);
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 1,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(8);
            const right = new Float32Array(8);

            await expect(backend.renderInto({ frameCount: 8, left, right }, 8)).rejects.toThrow(
                'the section pull failed'
            );

            expect(transport.cancels).toEqual([transport.begins[0]!.renderId]);
        });

        it('does not begin the sectioned retry when the export was already cancelled', async () => {
            const abort = new AbortController();
            const transport = streamingTransport({
                reply: () => interleavedBytes(3, () => 0),
                oneShot: () => {
                    abort.abort();
                    return Promise.reject(
                        new Error('offline-render-head-past-ceiling: frame count 6 plus a 512-frame head')
                    );
                },
            });
            const backend = createNativeOfflineGraphBackend({ sampleRate: SAMPLE_RATE, transport });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(6);
            const right = new Float32Array(6);

            await expect(
                backend.renderInto({ frameCount: 6, left, right }, 6, { abortSignal: abort.signal })
            ).rejects.toThrow('offline-render-head-past-ceiling');

            expect(transport.renders).toHaveLength(1);
            expect(transport.begins).toEqual([]);
            expect(transport.cancels).toEqual([transport.renders[0]!.renderId]);
        });

        it('keeps pulling through sections that lie wholly inside the compensation head', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    if (index < 2) {
                        return new Uint8Array(0);
                    }
                    const offset = (index - 2) * 4;
                    const count = Math.min(4, begin.frames - offset);
                    return interleavedBytes(count, (frame) => offset + frame);
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 1,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const left = new Float32Array(8);
            const right = new Float32Array(8);

            await backend.renderInto({ frameCount: 8, left, right }, 8);

            expect(transport.pulls).toHaveLength(4);
            expect([...left]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
            expect(transport.cancels).toEqual([]);
        });

        it('signals the native cancel when the abort signal is already aborted', async () => {
            const transport = streamingTransport({
                reply: (begin, index) => {
                    const offset = index * 4;
                    return interleavedBytes(Math.min(4, begin.frames - offset), () => 0);
                },
            });
            const backend = createNativeOfflineGraphBackend({
                sampleRate: SAMPLE_RATE,
                transport,
                oneShotFrameLimit: 1,
            });
            await backend.apply({ schemaVersion: 1, commands: [] });
            const abort = new AbortController();
            abort.abort();
            const left = new Float32Array(8);
            const right = new Float32Array(8);

            await backend.renderInto({ frameCount: 8, left, right }, 8, { abortSignal: abort.signal });

            expect(transport.cancels).toEqual([transport.begins[0]!.renderId]);
        });
    });
});
