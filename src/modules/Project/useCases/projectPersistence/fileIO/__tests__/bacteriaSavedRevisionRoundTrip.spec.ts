import { afterEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    getAddedDeviceParameterValues,
    normalizeTrack,
    projectTrackToLiveStrip,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import {
    configureAudioDeviceRuntimeSink,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../../../../models/ProjectData';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';
import { hydrateArrangementTracks } from '../hydrateArrangementTracks';
import { serializeArrangementTracks } from '../serializeArrangementTracks';

const { createMockAudioContext } = await vi.hoisted(async () => {
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    vi.stubGlobal('AudioContext', createMockAudioContext);
    return { createMockAudioContext };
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

        const project = {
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
        };
        const bytes = new TextEncoder().encode(JSON.stringify(project));
        const onDisk: unknown = JSON.parse(new TextDecoder().decode(bytes));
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
            constructor(_ctx: BaseAudioContext, name: string, nodeOptions: AudioWorkletNodeOptions) {
                if (name === 'bacteria-processor') {
                    options.push(nodeOptions);
                }
                queueMicrotask(() => this.port.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } })));
            }
            port = {
                postMessage: vi.fn(),
                onmessage: null as ((event: MessageEvent) => void) | null,
                close: vi.fn(),
            };
            connect = vi.fn();
            disconnect = vi.fn();
        }
        vi.stubGlobal('AudioContext', createMockAudioContext);
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))));

        fillAudioEngineToken();
        const audioEngine = readAudioEngine();
        configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        initEngineDeviceCollaborators();
        try {
            await audioEngine.initialize();
            trackStore.set({ tracks: [restored], selectedTrackId: null, ghostClips: [] });
            expect(projectTrackToLiveStrip({ trackId: restored.id })).toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            await vi.waitFor(() => expect(options).toHaveLength(2));
            expect(options.map((option) => option.processorOptions?.correctedLinearCrossover)).toEqual([true, false]);
        } finally {
            audioEngine.resetGraph();
            audioEngine.setUseCaseDeviceCollaborators(null);
            configureRuntimeGraphProjectRevisionValidator(null);
            configureRuntimeGraphTopologyValidator(null);
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        }
    });
});
