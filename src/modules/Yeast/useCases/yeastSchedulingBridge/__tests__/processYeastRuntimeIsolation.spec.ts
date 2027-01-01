import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MidiEvent } from '../../../models/MidiEvent';

const yeastStore = vi.hoisted(() => ({
    value: {
        processors: [
            {
                id: 'arp-1',
                type: 'arpeggiator' as const,
                name: 'Arpeggiator',
                bypassed: false,
                params: { rate_denom: 16 },
            },
        ],
        uiLevel: 1 as const,
    },
    set: vi.fn(),
}));

const processRuntimeTransaction = vi.hoisted(() =>
    vi.fn<(input: unknown) => Promise<MidiEvent[] | null>>(() => Promise.resolve([]))
);
const runtimeStatus = vi.hoisted(() => vi.fn(() => 'ready' as const));
const runtimeError = vi.hoisted(() => vi.fn(() => undefined));
const resetRuntimePreview = vi.hoisted(() => vi.fn());
const isPreviewCaptureEnabled = vi.hoisted(() => vi.fn(() => false));

vi.mock('../../../stores/yeastStore', () => ({
    yeastStore,
    // Rack reads are per device instance (issue #2422): a named rack resolves
    // to that device's stored state. The old guard name (`getYeastRack`, a
    // main-thread MidiRack request) is gone with the engine isolation work.
    readYeastRack: () => yeastStore.value,
    // The runtime-status publish routes through the processed rack; with no
    // device pinned the temporary-pin path is never taken here.
    getPinnedYeastDevice: () => null,
    setActiveYeastDevice: vi.fn(),
    yeastDeviceIdsInProjectOrder: () => ['rack-a'],
}));

vi.mock('../../../engine/yeastRuntime', () => ({
    getYeastRuntimeError: runtimeError,
    getYeastRuntimeStatus: runtimeStatus,
    processYeastRuntimeTransaction: processRuntimeTransaction,
    resetYeastRuntimePreview: resetRuntimePreview,
}));

vi.mock('../../../engine/yeastPreviewTap', () => ({
    yeastPreviewTap: { isEnabled: isPreviewCaptureEnabled },
}));

const { processYeastMidi } = await import('../processYeastMidi');

const context = {} as BaseAudioContext;
const transport = {
    sampleRate: 48000,
    bpm: 120,
    ppqPosition: 0,
    isPlaying: true,
    barIndex: 0,
    beatInBar: 0,
    timeSigNum: 4,
    timeSigDen: 4,
    loopEnabled: false,
    loopStartPpq: 0,
    loopEndPpq: 0,
};

describe('processYeastMidi — Worker-only runtime', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        isPreviewCaptureEnabled.mockReturnValue(false);
        processRuntimeTransaction.mockResolvedValue([
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } },
        ]);
    });

    it('publishes projection and processes only through the engine runtime boundary', async () => {
        const events = [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 96 } }];

        await expect(
            processYeastMidi({
                context,
                trackId: 'track-a',
                events,
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport,
            })
        ).resolves.toEqual([{ timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } }]);

        expect(processRuntimeTransaction).toHaveBeenCalledWith({
            context,
            rackId: 'track-a',
            routeId: 'track-a',
            trackId: 'track-a',
            events,
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport,
            projection: [
                {
                    id: 'arp-1',
                    type: 'arpeggiator',
                    bypassed: false,
                    params: { rate_denom: 16 },
                },
            ],
        });
    });

    it('returns authored events when the Worker runtime is unavailable', async () => {
        processRuntimeTransaction.mockResolvedValue(null);
        const events = [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 96 } }];

        await expect(
            processYeastMidi({
                context,
                trackId: 'track-a',
                events,
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport,
            })
        ).resolves.toEqual(events);
        expect(processRuntimeTransaction).toHaveBeenCalledTimes(1);
    });

    it('passes authored events through when the Worker dies during processing', async () => {
        processRuntimeTransaction.mockRejectedValueOnce(new Error('Worker crashed'));
        const events = [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 96 } }];

        await expect(
            processYeastMidi({
                context,
                trackId: 'track-a',
                events,
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport,
            })
        ).resolves.toEqual(events);
        expect(processRuntimeTransaction).toHaveBeenCalledTimes(1);
    });

    it.each([
        {
            name: 'current success',
            current: true,
            reject: false,
            expectedPitch: 64,
            publish: 1,
            expectedWrites: [[{ ...yeastStore.value, runtimeStatus: 'ready' }]],
        },
        { name: 'stale success', current: false, reject: false, expectedPitch: 64, publish: 0, expectedWrites: [] },
        {
            name: 'current rejection',
            current: true,
            reject: true,
            expectedPitch: 60,
            publish: 1,
            expectedWrites: [[{ ...yeastStore.value, runtimeStatus: 'ready' }]],
        },
        { name: 'stale rejection', current: false, reject: true, expectedPitch: 60, publish: 0, expectedWrites: [] },
    ])('publishes status only for $name', async ({ current, reject, expectedPitch, publish, expectedWrites }) => {
        const pending = Promise.withResolvers<MidiEvent[] | null>();
        processRuntimeTransaction.mockReturnValueOnce(pending.promise);
        const events: MidiEvent[] = [{ timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 96 } }];
        const transformed: MidiEvent[] = [
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 96 } },
        ];
        let witness = true;
        const browserPlayStartup = { isCurrent: () => witness, claimColdStart: () => true, allowExtendedStartup: true };
        const result = processYeastMidi({
            context,
            trackId: 'track-a',
            events,
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport,
            browserPlayStartup,
        });
        expect(processRuntimeTransaction).toHaveBeenCalledTimes(1);
        witness = current;
        if (reject) {
            pending.reject(new Error('Worker failed'));
        } else {
            pending.resolve(transformed);
        }
        await expect(result).resolves.toEqual([
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: expectedPitch, velocity: 96 } },
        ]);
        expect(runtimeStatus).toHaveBeenCalledTimes(publish);
        expect(yeastStore.set).toHaveBeenCalledTimes(publish);
        expect(yeastStore.set.mock.calls).toEqual(expectedWrites);
    });

    it('routes an empty rack through the runtime so default-state preview is published with audible pass-through', async () => {
        yeastStore.value = { processors: [], uiLevel: 1 };
        isPreviewCaptureEnabled.mockReturnValueOnce(true);
        const events = [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 96 } }];
        processRuntimeTransaction.mockResolvedValueOnce(events);

        await expect(
            processYeastMidi({
                context,
                rackId: 'rack-a',
                routeId: 'route-a',
                trackId: 'track-a',
                events,
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport,
            })
        ).resolves.toEqual(events);

        expect(processRuntimeTransaction).toHaveBeenCalledWith({
            context,
            rackId: 'rack-a',
            routeId: 'route-a',
            trackId: 'track-a',
            events,
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport,
            projection: [],
        });
        expect(resetRuntimePreview).not.toHaveBeenCalled();
    });
});
