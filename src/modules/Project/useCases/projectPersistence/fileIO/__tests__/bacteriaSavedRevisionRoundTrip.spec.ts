import { afterEach, describe, expect, it, vi } from 'vitest';

import { getAddedDeviceParameterValues, normalizeTrack, runtimeGraphTopology } from '#/modules/Arrangement/useCases';
import { createBacteriaNode } from '#/modules/AudioEngine/engine/BacteriaNode';

import { CURRENT_PROJECT_VERSION } from '../../../../models/ProjectData';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';
import { hydrateArrangementTracks } from '../hydrateArrangementTracks';
import { serializeArrangementTracks } from '../serializeArrangementTracks';

vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: () => 'other' as const,
        isSettled: () => true,
    })),
}));

vi.mock('#/modules/AudioEngine/engine/pluginHostingErrors', () => ({ requireSharedArrayBuffer: vi.fn() }));
vi.mock('#/modules/AudioEngine/worklets/bacteriaProcessor.ts?worker&url', () => ({ default: 'bacteria-processor-url' }));
vi.mock('#/modules/AudioEngine/engine/telemetryAllocator', async () => {
    const actual = await vi.importActual<typeof import('#/modules/AudioEngine/engine/telemetryAllocator')>(
        '#/modules/AudioEngine/engine/telemetryAllocator'
    );
    return { ...actual, telemetryAllocator: { allocateSlot: vi.fn(() => null), releaseSlot: vi.fn() } };
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Bacteria construction revision in project files', () => {
    it('preserves new and legacy construction choices through save and reopen', async () => {
        const defaults = getAddedDeviceParameterValues('bacteria');
        if (!defaults) {
            throw new Error('Bacteria must be available as an added device');
        }
        const legacyValues: Record<string, number> = { ...defaults, mix: 0.37 };
        delete legacyValues.linearCrossoverRevision;
        const track = normalizeTrack({
            id: 'track-bacteria',
            name: 'Bacteria',
            kind: 'audio',
            clips: [],
            devices: [
                {
                    id: 'new-bacteria',
                    name: 'Bacteria',
                    type: 'bacteria',
                    bypassed: false,
                    parameterValues: { ...defaults, mix: 0.63 },
                },
                {
                    id: 'legacy-bacteria',
                    name: 'Bacteria',
                    type: 'bacteria',
                    bypassed: false,
                    parameterValues: legacyValues,
                },
            ],
        });

        const onDisk: unknown = JSON.parse(
            JSON.stringify({
                version: CURRENT_PROJECT_VERSION,
                meta: {
                    projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
                    name: 'Bacteria round trip',
                    createdAt: 0,
                    updatedAt: 0,
                    keyRoot: 0,
                    scaleName: 'major',
                    tuning: { name: '12-TET', frequencies: [440] },
                },
                arrangement: { tracks: serializeArrangementTracks([track]) },
            })
        );
        if (!isHydratableProjectData(onDisk)) {
            throw new Error('Bacteria project was rejected by the import validator');
        }
        const [savedTrack] = onDisk.arrangement.tracks;
        expect(savedTrack?.devices?.[0]?.parameterValues).toMatchObject({ linearCrossoverRevision: 2, mix: 0.63 });
        expect(savedTrack?.devices?.[1]?.parameterValues).not.toHaveProperty('linearCrossoverRevision');

        const [restored] = hydrateArrangementTracks(onDisk.arrangement.tracks);
        if (!restored) {
            throw new Error('Bacteria track was not restored');
        }
        expect(restored.devices[0]?.parameterValues).toMatchObject({ linearCrossoverRevision: 2, mix: 0.63 });
        expect(restored.devices[1]?.parameterValues).toMatchObject({ mix: 0.37 });
        expect(restored.devices[1]?.parameterValues).not.toHaveProperty('linearCrossoverRevision');

        const options: AudioWorkletNodeOptions[] = [];
        class FakeWorkletNode {
            constructor(_ctx: BaseAudioContext, _name: string, nodeOptions: AudioWorkletNodeOptions) {
                options.push(nodeOptions);
            }
            port = { postMessage: vi.fn(), onmessage: null, close: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
        }
        class FakeAudioContext {}
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        vi.stubGlobal('AudioContext', FakeAudioContext);
        const context = new FakeAudioContext() as unknown as BaseAudioContext;

        const topology = runtimeGraphTopology.createWebAudioNode(restored);
        for (const device of topology.devices) {
            const node = await createBacteriaNode(context, undefined, undefined, {
                trackId: restored.id,
                deviceId: device.id,
                deviceType: device.type,
                parameterIds: [...device.parameterIds],
            });
            node.destroy();
        }
        expect(options.map((option) => option.processorOptions?.correctedLinearCrossover)).toEqual([true, false]);
    });
});
