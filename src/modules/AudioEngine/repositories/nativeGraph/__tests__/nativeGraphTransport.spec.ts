import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke, invokeForBinaryResponse, isDesktopRuntime } from '#/utils/desktopBridge';

import { createDesktopNativeGraphTransport, type NativeLevainBankLayout } from '../nativeGraphTransport';
import { probeNativeGraphTransport } from '../probeNativeGraphTransport';
import { type NativeGraphWireBatch } from '../serializeAudioGraphCommand';

vi.mock('#/utils/desktopBridge', () => ({
    desktopInvoke: vi.fn(),
    invokeForBinaryResponse: vi.fn(),
    isDesktopRuntime: vi.fn(),
}));

const BATCH: NativeGraphWireBatch = {
    schemaVersion: 1,
    commands: [{ kind: 'set-transport', playing: true, positionSeconds: 0 }],
};

describe('createDesktopNativeGraphTransport', () => {
    it('registers material through register_timeline_sample with the trailing byte payload', async () => {
        const pcm = new Uint8Array([0, 0, 128, 63, 0, 0, 128, 63]);
        vi.mocked(desktopInvoke).mockResolvedValue({ frames: 1 });

        const result = await createDesktopNativeGraphTransport().registerTimelineSample({
            sampleId: 'take-1',
            sampleRate: 44_100,
            channels: 2,
            pcm,
        });

        expect(desktopInvoke).toHaveBeenCalledWith('register_timeline_sample', {
            sampleId: 'take-1',
            sampleRate: 44_100,
            channels: 2,
            pcm,
        });
        expect(result).toEqual({ frames: 1 });
    });

    it('opens a Levain bank through begin_levain_bank', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({ bankKey: 'strings@1' });

        const result = await createDesktopNativeGraphTransport().beginLevainBank({
            bankKey: 'strings@1',
            instrumentId: 'strings',
        });

        expect(desktopInvoke).toHaveBeenCalledWith('begin_levain_bank', {
            bankKey: 'strings@1',
            instrumentId: 'strings',
        });
        expect(result).toEqual({ bankKey: 'strings@1' });
    });

    it('stages bank material through register_levain_sample with the trailing byte payload', async () => {
        const pcm = new Uint8Array([0, 0, 128, 63, 0, 0, 0, 0]);
        vi.mocked(desktopInvoke).mockResolvedValue({ frames: 2 });

        const result = await createDesktopNativeGraphTransport().registerLevainSample({
            bankKey: 'strings@1',
            sampleId: 'a3.wav',
            sampleRate: 44_100,
            channels: 1,
            pcm,
        });

        expect(desktopInvoke).toHaveBeenCalledWith('register_levain_sample', {
            bankKey: 'strings@1',
            sampleId: 'a3.wav',
            sampleRate: 44_100,
            channels: 1,
            pcm,
        });
        expect(result).toEqual({ frames: 2 });
    });

    it('closes a Levain bank through commit_levain_bank with its zone layout', async () => {
        const layout: NativeLevainBankLayout = {
            zones: [
                {
                    sampleId: 'a3.wav',
                    articulationId: 0,
                    rootNote: 69,
                    loKey: 0,
                    hiKey: 127,
                    loVel: 0,
                    hiVel: 127,
                    rrPos: 0,
                    rrLen: 1,
                    micId: 0,
                    isRelease: false,
                    loopMode: 'none',
                    loopStart: 0,
                    loopEnd: 0,
                    loopCrossfade: 0,
                    gainDb: 0,
                    attack: 0,
                    decay: 0,
                    sustain: 1,
                    release: 0.05,
                },
            ],
            legatoTransitions: [],
            numArticulations: 1,
            numMics: 1,
        };
        const ack = { samples: 1, zones: 1, legatoTransitions: 0, bytes: 4 };
        vi.mocked(desktopInvoke).mockResolvedValue(ack);

        const result = await createDesktopNativeGraphTransport().commitLevainBank({
            bankKey: 'strings@1',
            layout,
        });

        expect(desktopInvoke).toHaveBeenCalledWith('commit_levain_bank', { bankKey: 'strings@1', layout });
        expect(result).toBe(ack);
    });

    it('drops a Levain bank through release_levain_bank', async () => {
        const ack = { bankKey: 'strings@1', released: true };
        vi.mocked(desktopInvoke).mockResolvedValue(ack);

        const result = await createDesktopNativeGraphTransport().releaseLevainBank({
            bankKey: 'strings@1',
        });

        expect(desktopInvoke).toHaveBeenCalledWith('release_levain_bank', { bankKey: 'strings@1' });
        expect(result).toBe(ack);
    });

    it('renders through render_graph_offline on the binary-response path', async () => {
        const bytes = new Uint8Array(8);
        vi.mocked(invokeForBinaryResponse).mockResolvedValue(bytes);

        const result = await createDesktopNativeGraphTransport().renderGraphOffline({
            batch: BATCH,
            frames: 1,
            sampleRate: 48_000,
        });

        expect(invokeForBinaryResponse).toHaveBeenCalledWith({
            command: 'render_graph_offline',
            args: { batch: BATCH, frames: 1, sampleRate: 48_000, renderId: null, printsCompensationHead: false },
        });
        expect(result).toBe(bytes);
    });

    it('asks render_graph_offline to trim the compensation head when the render prints it', async () => {
        vi.mocked(invokeForBinaryResponse).mockResolvedValue(new Uint8Array(8));

        await createDesktopNativeGraphTransport().renderGraphOffline({
            batch: BATCH,
            frames: 1,
            sampleRate: 48_000,
            printsCompensationHead: true,
        });

        expect(invokeForBinaryResponse).toHaveBeenCalledWith({
            command: 'render_graph_offline',
            args: { batch: BATCH, frames: 1, sampleRate: 48_000, renderId: null, printsCompensationHead: true },
        });
    });

    it('names a cancellable render by its id on render_graph_offline', async () => {
        vi.mocked(invokeForBinaryResponse).mockResolvedValue(new Uint8Array(8));

        await createDesktopNativeGraphTransport().renderGraphOffline({
            batch: BATCH,
            frames: 1,
            sampleRate: 48_000,
            renderId: 'bounce-7',
        });

        expect(invokeForBinaryResponse).toHaveBeenCalledWith({
            command: 'render_graph_offline',
            args: {
                batch: BATCH,
                frames: 1,
                sampleRate: 48_000,
                renderId: 'bounce-7',
                printsCompensationHead: false,
            },
        });
    });

    it('cancels a render by its id through cancel_graph_offline', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue(undefined);

        await createDesktopNativeGraphTransport().cancelGraphOfflineRender?.('bounce-7');

        expect(desktopInvoke).toHaveBeenCalledWith('cancel_graph_offline', { renderId: 'bounce-7' });
    });

    it('applies live batches through apply_graph_commands', async () => {
        const applyResult = { acceptance: 'accepted', application: 'applied' };
        vi.mocked(desktopInvoke).mockResolvedValue(applyResult);

        const result = await createDesktopNativeGraphTransport().applyGraphCommands({ batch: BATCH });

        expect(desktopInvoke).toHaveBeenCalledWith('apply_graph_commands', { batch: BATCH });
        expect(result).toBe(applyResult);
    });

    it('probes through map_graph_batch with the prior beside the incoming batch', async () => {
        const mapResult = { acceptance: 'accepted', application: 'applied', reports: [] };
        vi.mocked(desktopInvoke).mockResolvedValue(mapResult);
        const prior = BATCH.commands;

        const result = await createDesktopNativeGraphTransport().mapGraphBatch({
            prior,
            batch: BATCH,
            sampleRate: 48_000,
        });

        // An absent session crosses as an explicit `null`: the seam orders
        // named arguments positionally, and the addon reads null as "no
        // session" — an `undefined` hole would deserialize the same today but
        // depends on it, so the transport states the absence.
        expect(desktopInvoke).toHaveBeenCalledWith('map_graph_batch', {
            prior,
            batch: BATCH,
            sampleRate: 48_000,
            session: null,
        });
        expect(result).toBe(mapResult);
    });

    it('carries a mapping session key through map_graph_batch when the caller resumes one', async () => {
        const mapResult = { acceptance: 'accepted', application: 'applied', reports: [] };
        vi.mocked(desktopInvoke).mockResolvedValue(mapResult);
        const session = { sessionId: 'offline-abc', revision: 3 };

        await createDesktopNativeGraphTransport().mapGraphBatch({
            prior: [],
            batch: BATCH,
            sampleRate: 48_000,
            session,
        });

        expect(desktopInvoke).toHaveBeenCalledWith('map_graph_batch', {
            prior: [],
            batch: BATCH,
            sampleRate: 48_000,
            session,
        });
    });

    it('carries lifecycle actions explicitly and uploads fenced PCM as raw trailing bytes', async () => {
        const transport = createDesktopNativeGraphTransport();
        const request = { action: 'retire' as const, owner: 'owner-1' };
        await transport.timelineSampleLifecycle?.(request);
        const pcm = new Uint8Array(4);
        await transport.registerTimelineMaterial?.({
            lease: 'lease-1',
            sampleId: 'take',
            version: 'v1',
            sampleRate: 48_000,
            channels: 1,
            pcm,
        });
        expect(desktopInvoke).toHaveBeenCalledWith('timeline_sample_lifecycle', { request });
        expect(desktopInvoke).toHaveBeenCalledWith('register_timeline_material', {
            lease: 'lease-1',
            sampleId: 'take',
            version: 'v1',
            sampleRate: 48_000,
            channels: 1,
            pcm,
        });
    });
});

describe('probeNativeGraphTransport', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it.each([
        ['true capability', { fractionalClipFadeIntervals: true }, 'accepted', 'applied', true, true],
        ['absent capability', undefined, 'accepted', 'applied', true, false],
        ['false capability', { fractionalClipFadeIntervals: false }, 'accepted', 'applied', true, false],
        ['malformed capability', 'true', 'accepted', 'applied', true, false],
        ['mismatched correlation', { fractionalClipFadeIntervals: true }, 'accepted', 'applied', false, false],
        ['rejected', { fractionalClipFadeIntervals: true }, 'rejected', 'not-applied', true, false],
        ['not applied', { fractionalClipFadeIntervals: true }, 'accepted', 'needs-reconcile', true, false],
    ])('recognizes %s only when trusted', async (_name, graphCapabilities, acceptance, application, echo, expected) => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockImplementation(async (_command, args) => {
            const request = args as { batch: { correlation: { appRevision: number; projectRevision: string } } };
            return {
                acceptance,
                application,
                correlation: echo ? request.batch.correlation : { appRevision: 0, projectRevision: 'other' },
                graphCapabilities,
            };
        });
        const result = await probeNativeGraphTransport();
        expect(result.available).toBe(true);
        if (!result.available) {
            throw new Error('expected availability');
        }
        expect(result.graphCapabilities?.fractionalClipFadeIntervals === true).toBe(expected);
        expect(desktopInvoke).toHaveBeenLastCalledWith('map_graph_batch', {
            prior: [],
            batch: {
                schemaVersion: 1,
                commands: [],
                correlation: { appRevision: 0, projectRevision: expect.any(String) },
            },
            sampleRate: 48_000,
            session: null,
        });
    });

    it('retains legacy availability for an uncorrelated reply', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue({ acceptance: 'accepted', application: 'applied' });
        expect(await probeNativeGraphTransport()).toMatchObject({ available: true });
    });

    it('retains legacy availability for malformed fulfilled responses', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue(null);
        expect(await probeNativeGraphTransport()).toMatchObject({ available: true });
    });

    it('reports browser runtime without invoking the bridge', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        expect(await probeNativeGraphTransport()).toMatchObject({ available: false, runtime: 'browser' });
        expect(desktopInvoke).not.toHaveBeenCalled();
    });

    it('reports a thrown desktop invocation', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockRejectedValue(new Error('missing addon'));
        expect(await probeNativeGraphTransport()).toMatchObject({
            available: false,
            runtime: 'desktop',
            reason: 'native graph commands unavailable: missing addon',
        });
    });
});
