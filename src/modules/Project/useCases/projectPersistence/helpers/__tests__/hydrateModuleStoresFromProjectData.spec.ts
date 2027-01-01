import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { DEFAULT_PAN_LAW_DB, type PanLawDb } from '#/utils/audioLevelLaw';

import { hydrateModuleStoresFromProjectData } from '../hydrateModuleStoresFromProjectData';
import { type HydratableProjectData } from '../isHydratableProjectData';

const mocks = vi.hoisted(() => ({
    restoreAdjustmentLayerSnapshot: vi.fn(),
    replaceChordTrackState: vi.fn(),
    hydrateGrooveTemplates: vi.fn(),
    hydrateYeastState: vi.fn(),
    hydrateClipGainEnvelopes: vi.fn(),
    hydrateClipWarpStates: vi.fn(),
    hydrateModulationState: vi.fn(),
    hydrateCvGateState: vi.fn(),
    setPanLawValue: vi.fn(),
    setSidechainRoutes: vi.fn(),
    restoreTransportSnapshot: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    restoreAdjustmentLayerSnapshot: mocks.restoreAdjustmentLayerSnapshot,
    hydrateClipGainEnvelopes: mocks.hydrateClipGainEnvelopes,
    hydrateClipWarpStates: mocks.hydrateClipWarpStates,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setPanLawValue: mocks.setPanLawValue,
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    hydrateModulationState: mocks.hydrateModulationState,
}));

vi.mock('#/modules/CvGate/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CvGate/useCases')>()),
    hydrateCvGateState: mocks.hydrateCvGateState,
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    replaceChordTrackState: mocks.replaceChordTrackState,
    hydrateGrooveTemplates: mocks.hydrateGrooveTemplates,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    setSidechainRoutes: mocks.setSidechainRoutes,
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    restoreTransportSnapshot: mocks.restoreTransportSnapshot,
}));

vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    hydrateYeastState: mocks.hydrateYeastState,
}));

type HydratableProjectDataOverrides = Pick<
    HydratableProjectData,
    | 'adjustmentLayers'
    | 'automation'
    | 'chordTrack'
    | 'cvGate'
    | 'gainEnvelopes'
    | 'warpStates'
    | 'grooves'
    | 'markers'
    | 'modulation'
    | 'sidechainRoutes'
    | 'transport'
    | 'vcaGroups'
    | 'yeast'
> & {
    meta?: Partial<HydratableProjectData['meta']>;
};

function createHydratableProjectData(overrides: HydratableProjectDataOverrides = {}): HydratableProjectData {
    const { meta: metaOverrides, ...restOverrides } = overrides;

    return {
        version: 1,
        meta: {
            name: 'Project',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'Major',
            tuning: { name: 'Equal temperament', frequencies: [] },
            ...metaOverrides,
        },
        arrangement: { tracks: [] },
        ...restOverrides,
    };
}

describe('hydrateModuleStoresFromProjectData', () => {
    beforeEach(() => {
        registerProjectLifecycle();
        vi.clearAllMocks();
    });

    it('delegates transport, adjustment layers, and routes to their owning modules', () => {
        const transport = {
            tempo: 128,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: true,
            metronomeEnabled: true,
            metronomeVolume: 0.7,
            punchInEnabled: true,
            punchInBeat: 2,
            punchOutBeat: 8,
            countInEnabled: true,
            countInBars: 2,
            preRollEnabled: true,
            preRollBars: 1,
            masterGain: 0.8,
        } satisfies NonNullable<HydratableProjectData['transport']>;
        const adjustmentLayers = {
            layers: [
                {
                    id: 'layer-1',
                    name: 'Master EQ',
                    effectType: 'eq',
                    parameters: [{ name: 'Low Cut', value: 80, min: 20, max: 500, unit: 'Hz' }],
                    affectedTrackIds: ['track-1'],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#66ccff',
                },
            ],
        } satisfies NonNullable<HydratableProjectData['adjustmentLayers']>;
        const sidechainRoutes = [
            {
                id: 'route-1',
                sourceTrackId: 'source',
                targetTrackId: 'target',
                targetDeviceId: 'device',
                targetParameterId: 'threshold',
                gain: 1,
            },
        ] satisfies NonNullable<HydratableProjectData['sidechainRoutes']>;

        hydrateModuleStoresFromProjectData(
            createHydratableProjectData({ transport, adjustmentLayers, sidechainRoutes })
        );

        expect(mocks.restoreTransportSnapshot).toHaveBeenCalledWith(transport);
        expect(mocks.restoreAdjustmentLayerSnapshot).toHaveBeenCalledWith(adjustmentLayers);
        expect(mocks.setSidechainRoutes).toHaveBeenCalledWith(sidechainRoutes);
    });

    it('restores transport unconditionally: an absent block reaches the sanitizer instead of staying seeded', () => {
        // A transport-less project file (e.g. a foreign import) must land on the
        // model defaults, not on the preference-seeded transport the preceding
        // reset installed; `restoreTransportSnapshot(undefined)` sanitizes the
        // absent block to those defaults.
        hydrateModuleStoresFromProjectData(createHydratableProjectData());

        expect(mocks.restoreTransportSnapshot).toHaveBeenCalledWith(undefined);
        expect(mocks.restoreAdjustmentLayerSnapshot).toHaveBeenCalledWith(undefined);
        expect(mocks.replaceChordTrackState).toHaveBeenCalledWith(undefined);
        expect(mocks.hydrateGrooveTemplates).toHaveBeenCalledWith({ templates: [], assignments: [] });
        expect(mocks.hydrateYeastState).toHaveBeenCalledWith(undefined);
        expect(mocks.setSidechainRoutes).toHaveBeenCalledWith([]);
        expect(mocks.setPanLawValue).toHaveBeenCalledWith(DEFAULT_PAN_LAW_DB);
    });

    it('forwards explicit project panLawDb to AudioEngine', () => {
        hydrateModuleStoresFromProjectData(createHydratableProjectData({ meta: { panLawDb: -6 } }));

        expect(mocks.setPanLawValue).toHaveBeenCalledExactlyOnceWith(-6);
    });

    it('normalizes -0 panLawDb to +0 before pushing to AudioEngine', () => {
        hydrateModuleStoresFromProjectData(createHydratableProjectData({ meta: { panLawDb: -0 } }));

        expect(mocks.setPanLawValue).toHaveBeenCalledOnce();
        expect(Object.is(mocks.setPanLawValue.mock.calls[0]?.[0], 0)).toBe(true);
    });

    it('falls back to DEFAULT_PAN_LAW_DB when persisted panLawDb is invalid', () => {
        hydrateModuleStoresFromProjectData(createHydratableProjectData({ meta: { panLawDb: -12 as PanLawDb } }));

        expect(mocks.setPanLawValue).toHaveBeenCalledExactlyOnceWith(DEFAULT_PAN_LAW_DB);
    });

    it('forwards the device-keyed yeast racks to the Yeast module untouched', () => {
        // Issue #2422: the file carries one rack per Yeast device; hydration
        // must hand the whole device-keyed section to the Yeast module, which
        // writes each rack under its own device id.
        const yeast = {
            racks: {
                'device-a': {
                    processors: [
                        {
                            id: 'up',
                            type: 'transposer' as const,
                            name: 'Up',
                            bypassed: false,
                            params: { semitones: 12 },
                        },
                    ],
                },
                'device-b': { processors: [] },
            },
        } satisfies NonNullable<HydratableProjectData['yeast']>;

        hydrateModuleStoresFromProjectData(createHydratableProjectData({ yeast }));

        expect(mocks.hydrateYeastState).toHaveBeenCalledWith(yeast);
    });

    it('routes every persisted mix-state field to the module that owns it', () => {
        const gainEnvelopes = [
            { clipId: 'clip-vox', enabled: true, points: [{ id: 'point-a', beatOffset: 2, gainDb: -4 }] },
        ];
        const warpStates = [
            {
                clipId: 'clip-vox',
                enabled: true,
                markers: [{ id: 'm1', originalBeat: 0, warpedBeat: 0.5 }],
                stretchMode: 'wsola' as const,
                originalTempo: 120,
            },
        ];
        const modulation = {
            modulators: [
                {
                    id: 'mod-1',
                    name: 'Filter LFO',
                    trackId: 'track-bass',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: false, phase: 0, depth: 1 },
                    mappings: [],
                    enabled: true,
                },
            ],
        };
        const cvGate = {
            outputs: [],
            voltageStandard: 'hz-per-volt',
            clockDivision: 2,
            triggerPulseMs: 5,
            gateThreshold: 1,
        };

        hydrateModuleStoresFromProjectData(
            createHydratableProjectData({ gainEnvelopes, warpStates, modulation, cvGate })
        );

        expect(mocks.hydrateClipGainEnvelopes).toHaveBeenCalledWith(gainEnvelopes);
        expect(mocks.hydrateClipWarpStates).toHaveBeenCalledWith(warpStates);
        expect(mocks.hydrateModulationState).toHaveBeenCalledWith(modulation);
        expect(mocks.hydrateCvGateState).toHaveBeenCalledWith(cvGate);
    });

    // Presence pin for the delegation above: a file with no mix state must still
    // reach every owner, because each owner's clear-on-absent is what stops the
    // previous project's VCA masters from attenuating this one's tracks.
    it('still reaches every mix-state owner when the file carries none', () => {
        hydrateModuleStoresFromProjectData(createHydratableProjectData());

        expect(mocks.hydrateClipGainEnvelopes).toHaveBeenCalledWith(undefined);
        expect(mocks.hydrateClipWarpStates).toHaveBeenCalledWith(undefined);
        expect(mocks.hydrateModulationState).toHaveBeenCalledWith(undefined);
        expect(mocks.hydrateCvGateState).toHaveBeenCalledWith(undefined);
    });

    it('hydrates persisted chord-track state through the owning MIDI use case', () => {
        const chordTrack = {
            enabled: true,
            events: [{ id: 'chord-1', beat: 0, root: 9, quality: 'minor', duration: 4 }],
        } satisfies NonNullable<HydratableProjectData['chordTrack']>;

        hydrateModuleStoresFromProjectData(createHydratableProjectData({ chordTrack }));

        expect(mocks.replaceChordTrackState).toHaveBeenCalledWith(chordTrack);
    });

    it('hydrates persisted groove state through the owning MIDI use case', () => {
        const grooves = {
            templates: [
                {
                    id: 'persisted-groove',
                    name: 'Persisted groove',
                    schemaVersion: 1,
                    subdivision: '1/16',
                    slots: [],
                    provenance: { type: 'user', sourceId: 'project-load' },
                },
            ],
            assignments: [],
        } satisfies NonNullable<HydratableProjectData['grooves']>;

        hydrateModuleStoresFromProjectData(createHydratableProjectData({ grooves }));

        expect(mocks.hydrateGrooveTemplates).toHaveBeenCalledWith(grooves);
    });

    it('hydrates durable Yeast processor identities through the owning use case', () => {
        const yeast = {
            processors: [{ id: 'durable-groove', type: 'groove', name: 'Groove', bypassed: false }],
        } satisfies NonNullable<HydratableProjectData['yeast']>;

        hydrateModuleStoresFromProjectData(createHydratableProjectData({ yeast }));

        expect(mocks.hydrateYeastState).toHaveBeenCalledWith(yeast);
    });

    it('leaves active arrangement and automation stores to the active-snapshot hydrator', () => {
        const trackStoreSet = vi.spyOn(trackStore, 'set');
        const markerStoreSet = vi.spyOn(markerStore, 'set');
        const automationStoreSet = vi.spyOn(automationStore, 'set');

        hydrateModuleStoresFromProjectData(
            createHydratableProjectData({
                adjustmentLayers: undefined,
                automation: { lanes: [] },
                markers: [],
                sidechainRoutes: undefined,
                transport: undefined,
            })
        );

        expect(trackStoreSet).not.toHaveBeenCalled();
        expect(markerStoreSet).not.toHaveBeenCalled();
        expect(automationStoreSet).not.toHaveBeenCalled();
        vi.restoreAllMocks();
    });
});
