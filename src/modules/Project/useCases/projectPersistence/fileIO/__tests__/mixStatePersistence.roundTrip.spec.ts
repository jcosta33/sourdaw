import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    __resetWarpStatesForTest,
    addWarpMarker,
    defaultTrackState,
    gainEnvelopeStore,
    getWarpState,
    trackStore,
    vcaGroupStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { modulationStore } from '#/modules/Automation/stores';
import { cvGateStore, defaultCvGateState } from '#/modules/CvGate/stores';

import { arrangementStore, defaultArrangementStoreState } from '../../../../stores/arrangementStore';
import { hydrateArrangementStoreFromProjectData } from '../../helpers/hydrateArrangementStoreFromProjectData';
import { hydrateModuleStoresFromProjectData } from '../../helpers/hydrateModuleStoresFromProjectData';
import { isHydratableProjectData, type HydratableProjectData } from '../../helpers/isHydratableProjectData';
import { buildProjectData } from '../buildProjectData';

vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({
    syncCurrentArrangementToStore: vi.fn(),
}));

/** −6 dB expressed as the linear multiplier the VCA master actually applies. */
const MINUS_SIX_DB_GAIN = 10 ** (-6 / 20);

/**
 * Serialize the live stores, cross the real JSON file boundary, wipe the live
 * stores the way a project switch does, then load the file back. Anything that
 * does not survive this returns as a module default — which for a VCA master is
 * unity, i.e. the whole submix comes back louder than it was saved.
 */
async function roundTripLiveProject(): Promise<void> {
    const built = await buildProjectData();
    if (!built) {
        throw new Error('expected buildProjectData to produce a snapshot');
    }

    const onDisk: unknown = JSON.parse(JSON.stringify(built.data));

    vcaGroupStore.set({ groups: [] });
    gainEnvelopeStore.set({ envelopes: {} });
    __resetWarpStatesForTest();
    modulationStore.set({ modulators: [] });
    cvGateStore.set(defaultCvGateState);

    if (!isHydratableProjectData(onDisk)) {
        throw new Error('the snapshot this build just wrote was rejected by its own import validator');
    }

    hydrateModuleStoresFromProjectData(onDisk);
}

describe('mix state save/load round-trip', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        vcaGroupStore.set({ groups: [] });
        gainEnvelopeStore.set({ envelopes: {} });
        __resetWarpStatesForTest();
        modulationStore.set({ modulators: [] });
        cvGateStore.set(defaultCvGateState);
    });

    it('serializes canonical VCA track gain and mute state in arrangement.tracks without emitting legacy vcaGroups', async () => {
        const vcaDrums = {
            ...createTrack({ id: 'vca-drums', name: 'Drums', kind: 'vca', withoutDefaultDevice: true }),
            gain: MINUS_SIX_DB_GAIN,
            muted: false,
        };
        const vcaFx = {
            ...createTrack({ id: 'vca-fx', name: 'FX', kind: 'vca', withoutDefaultDevice: true }),
            gain: 0.25,
            muted: true,
        };
        setTrackStoreState({ ...defaultTrackState, tracks: [vcaDrums, vcaFx] });

        const built = await buildProjectData();
        expect(built).not.toBeNull();
        expect(built!.data.vcaGroups).toBeUndefined();
        const serializedVcas = built!.data.arrangement.tracks.filter((track) => track.kind === 'vca');
        expect(serializedVcas.map((track) => ({ id: track.id, gain: track.gain, muted: track.muted }))).toEqual([
            { id: 'vca-drums', gain: MINUS_SIX_DB_GAIN, muted: false },
            { id: 'vca-fx', gain: 0.25, muted: true },
        ]);
    });

    it('migrates legacy vcaGroups once, saves without vcaGroups, and reopens without duplicate VCA tracks', async () => {
        arrangementStore.set(defaultArrangementStoreState);
        const legacyProject: HydratableProjectData = {
            version: 2,
            meta: {
                projectId: '22222222-2222-4222-8222-222222222222',
                name: 'Legacy VCA Round-Trip',
                createdAt: 100,
                updatedAt: 200,
                keyRoot: 0,
                scaleName: 'major',
                tuning: { name: '12-TET', frequencies: [] },
            },
            arrangement: {
                tracks: [
                    { id: 't-kick', name: 'Kick', kind: 'audio', clips: [], vcaGroupId: null },
                    { id: 't-snare', name: 'Snare', kind: 'audio', clips: [], vcaGroupId: 'vca-drums' },
                ],
            },
            vcaGroups: [
                {
                    id: 'vca-drums',
                    name: 'Drums',
                    gain: MINUS_SIX_DB_GAIN,
                    muted: true,
                    trackIds: ['t-kick', 't-snare'],
                },
            ],
        };

        hydrateArrangementStoreFromProjectData({ data: legacyProject });
        expect(arrangementStore.value?.vcaTracksMigrated).toBe(true);
        expect(trackStore.value?.tracks.filter((track) => track.kind === 'vca')).toHaveLength(1);

        const built = await buildProjectData();
        expect(built).not.toBeNull();
        expect(built!.data.vcaGroups).toBeUndefined();
        expect(built!.data.vcaTracksMigrated).toBe(true);

        const serializedJson = JSON.stringify(built!.data);
        const onDisk: unknown = JSON.parse(serializedJson);
        setTrackStoreState(defaultTrackState);
        vcaGroupStore.set({ groups: [] });
        arrangementStore.set(defaultArrangementStoreState);

        expect(isHydratableProjectData(onDisk)).toBe(true);
        if (!isHydratableProjectData(onDisk)) {
            return;
        }
        hydrateArrangementStoreFromProjectData({ data: onDisk });

        const reopenedTracks = trackStore.value?.tracks ?? [];
        const reopenedVcas = reopenedTracks.filter((track) => track.kind === 'vca');
        expect(reopenedVcas).toHaveLength(1);
        expect(reopenedVcas[0]).toMatchObject({
            id: 'vca-drums',
            name: 'Drums',
            kind: 'vca',
            gain: MINUS_SIX_DB_GAIN,
            muted: true,
        });
        expect(reopenedTracks.find((track) => track.id === 't-kick')?.vcaGroupId).toBe('vca-drums');
        expect(reopenedTracks.find((track) => track.id === 't-snare')?.vcaGroupId).toBe('vca-drums');
        expect(arrangementStore.value?.vcaTracksMigrated).toBe(true);
    });

    it('returns a clip gain envelope with its points and enabled flag', async () => {
        gainEnvelopeStore.set({
            envelopes: {
                'clip-vox': {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [
                        { id: 'point-a', beatOffset: 0, gainDb: 0 },
                        { id: 'point-b', beatOffset: 4, gainDb: -9.5 },
                    ],
                },
            },
        });

        await roundTripLiveProject();

        expect(vcaGroupStore.value?.groups).toEqual([]);
        expect(gainEnvelopeStore.value?.envelopes['clip-vox']).toEqual({
            clipId: 'clip-vox',
            enabled: true,
            points: [
                { id: 'point-a', beatOffset: 0, gainDb: 0 },
                { id: 'point-b', beatOffset: 4, gainDb: -9.5 },
            ],
        });
    });

    it('returns a clip warp marker that buildProjectData wrote into the project field', async () => {
        addWarpMarker('clip-vox', 1, 1.5);
        const savedMarkers = getWarpState('clip-vox').markers;
        expect(savedMarkers).toHaveLength(1);

        // Force the save field itself: if `buildProjectData` stops copying
        // `warpStateStore` into `data.warpStates`, the wipe below leaves the
        // marker gone after hydrate.
        const built = await buildProjectData();
        expect(built?.data.warpStates).toEqual([
            expect.objectContaining({
                clipId: 'clip-vox',
                markers: savedMarkers,
            }),
        ]);

        await roundTripLiveProject();

        expect(Object.keys(warpStateStore.value?.states ?? {})).toEqual(['clip-vox']);
        expect(getWarpState('clip-vox').markers).toEqual(savedMarkers);
    });

    it('returns a modulator with its config and mappings', async () => {
        modulationStore.set({
            modulators: [
                {
                    id: 'mod-1',
                    name: 'Filter LFO',
                    trackId: 'track-bass',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'triangle', rate: 0.5, sync: true, phase: 0.25, depth: 0.8 },
                    mappings: [
                        {
                            targetTrackId: 'track-bass',
                            targetDeviceId: 'device-filter',
                            targetParamId: 'cutoff',
                            amount: -0.6,
                        },
                    ],
                    enabled: true,
                },
            ],
        });

        await roundTripLiveProject();

        const modulator = modulationStore.value?.modulators[0];
        expect(modulator?.config).toEqual({
            kind: 'lfo',
            waveform: 'triangle',
            rate: 0.5,
            sync: true,
            phase: 0.25,
            depth: 0.8,
        });
        expect(modulator?.mappings).toEqual([
            { targetTrackId: 'track-bass', targetDeviceId: 'device-filter', targetParamId: 'cutoff', amount: -0.6 },
        ]);
    });

    it('returns CV/gate outputs and the voltage standard they were saved with', async () => {
        cvGateStore.set({
            ...defaultCvGateState,
            voltageStandard: 'hz-per-volt',
            clockDivision: 4,
            outputs: [
                {
                    id: 'cv-pitch-1',
                    name: 'Pitch',
                    outputChannel: 2,
                    type: 'cv-pitch',
                    minVoltage: -2,
                    maxVoltage: 8,
                    value: 1.5,
                    active: true,
                },
            ],
        });

        await roundTripLiveProject();

        expect(cvGateStore.value?.voltageStandard).toBe('hz-per-volt');
        expect(cvGateStore.value?.clockDivision).toBe(4);
        expect(cvGateStore.value?.outputs).toEqual([
            {
                id: 'cv-pitch-1',
                name: 'Pitch',
                outputChannel: 2,
                type: 'cv-pitch',
                minVoltage: -2,
                maxVoltage: 8,
                value: 1.5,
                active: true,
            },
        ]);
    });
});
