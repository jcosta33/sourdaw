import { expect } from 'vitest';

import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { defaultSidechainStoreState, sidechainStore } from '#/modules/Routing/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const SOURCE_TRACK_ID = 'dpt-source';
const TARGET_TRACK_ID = 'dpt-target';
const BUS_TRACK_ID = 'dpt-bus';
const COMPRESSOR_ID = 'dpt-comp';
const EQ_ID = 'dpt-eq';
const ROUTE_ID = 'dpt-sidechain-route';

type Snapshot = {
    tracks: typeof trackStore.value;
    sidechains: typeof sidechainStore.value;
};

function captureSnapshot(): Snapshot {
    return {
        tracks: structuredClone(trackStore.value),
        sidechains: structuredClone(sidechainStore.value),
    };
}

function restoreSnapshot(snapshot: Snapshot): void {
    setTrackStoreState(snapshot.tracks ?? { ...defaultTrackState, tracks: [] });
    sidechainStore.set(snapshot.sidechains ?? { routes: [] });
}

function seedDevicePresetWorld(options?: { readonly includeTargetTrack?: boolean; readonly frozen?: boolean }): void {
    const sourceTrack: Track = {
        ...createTrack({ id: SOURCE_TRACK_ID, name: 'Source', kind: 'audio', withoutDefaultDevice: true }),
        frozen: options?.frozen === true,
        sends: [{ busId: BUS_TRACK_ID, level: 0.6, preFader: false }],
        devices: [
            {
                id: COMPRESSOR_ID,
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: { 'comp-auto-makeup': 1, threshold: -12 },
            },
            {
                id: EQ_ID,
                name: 'EQ',
                type: 'builtin-eq',
                bypassed: false,
                parameterValues: { frequency: 1000 },
            },
        ],
    };
    const busTrack = createTrack({ id: BUS_TRACK_ID, name: 'Bus', kind: 'bus', withoutDefaultDevice: true });
    const tracks: Track[] = [sourceTrack, busTrack];
    if (options?.includeTargetTrack !== false) {
        tracks.push({
            ...createTrack({ id: TARGET_TRACK_ID, name: 'Target', kind: 'audio', withoutDefaultDevice: true }),
            devices: [
                {
                    id: 'dpt-target-comp',
                    name: 'Sidechain Comp',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: { threshold: -18 },
                },
            ],
        });
    }
    setTrackStoreState({ ...defaultTrackState, tracks });
    sidechainStore.set({
        routes: [
            {
                id: ROUTE_ID,
                sourceTrackId: SOURCE_TRACK_ID,
                targetTrackId: TARGET_TRACK_ID,
                targetDeviceId: 'dpt-target-comp',
                targetParameterId: 'threshold',
                gain: 0.85,
                tap: 'pre-fader',
            },
        ],
    });
}

function createFixture(options: {
    readonly title: string;
    readonly actionType: string;
    readonly seed?: { readonly includeTargetTrack?: boolean; readonly frozen?: boolean };
    readonly action: AppAction;
}): Slice1DivergedFixture {
    let saved: Snapshot | null = null;
    let seeded: Snapshot | null = null;
    return {
        title: options.title,
        actionType: options.actionType,
        createDivergedAction: () => {
            saved = captureSnapshot();
            seedDevicePresetWorld(options.seed);
            seeded = captureSnapshot();
            return structuredClone(options.action);
        },
        verifyRefusalNonEffects: () => {
            if (!seeded) {
                throw new Error(`Expected seeded snapshot for ${options.actionType}`);
            }
            expect(trackStore.value).toEqual(seeded.tracks);
            expect(sidechainStore.value).toEqual(seeded.sidechains ?? defaultSidechainStoreState);
        },
        cleanup: () => {
            if (saved) {
                restoreSnapshot(saved);
            }
            saved = null;
            seeded = null;
        },
    };
}

const DIVERGED_TOPOLOGY = {
    id: SOURCE_TRACK_ID,
    kind: 'audio' as const,
    devices: [
        { id: EQ_ID, type: 'builtin-eq', parameterIds: ['frequency'] },
        { id: COMPRESSOR_ID, type: 'builtin-compressor', parameterIds: ['comp-auto-makeup', 'threshold'] },
    ],
};

const MATCHING_TOPOLOGY = {
    id: SOURCE_TRACK_ID,
    kind: 'audio' as const,
    devices: [
        { id: COMPRESSOR_ID, type: 'builtin-compressor', parameterIds: ['comp-auto-makeup', 'threshold'] },
        { id: EQ_ID, type: 'builtin-eq', parameterIds: ['frequency'] },
    ],
};

export const DEVICE_PRESET_TEMPLATE_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createFixture({
        title: 'addSend refuses when the send already exists on the live track',
        actionType: 'addSend',
        action: {
            type: 'addSend',
            payload: {
                trackId: SOURCE_TRACK_ID,
                busId: BUS_TRACK_ID,
                level: 0.25,
                preFader: true,
                expectedAbsent: true,
            },
        },
    }),
    createFixture({
        title: 'removeSend refuses when live send level or preFader diverged',
        actionType: 'removeSend',
        action: {
            type: 'removeSend',
            payload: { trackId: SOURCE_TRACK_ID, busId: BUS_TRACK_ID, expectedLevel: 0.2, expectedPreFader: true },
        },
    }),
    createFixture({
        title: 'setSend refuses when live send level or preFader diverged',
        actionType: 'setSend',
        action: {
            type: 'setSend',
            payload: {
                trackId: SOURCE_TRACK_ID,
                busId: BUS_TRACK_ID,
                level: 0.4,
                preFader: true,
                expectedLevel: 0.2,
                expectedPreFader: false,
            },
        },
    }),
    createFixture({
        title: 'addSidechainRoute refuses when target track was deleted for a guarded route',
        actionType: 'addSidechainRoute',
        seed: { includeTargetTrack: false },
        action: {
            type: 'addSidechainRoute',
            payload: {
                sourceTrackId: SOURCE_TRACK_ID,
                targetTrackId: TARGET_TRACK_ID,
                routeId: 'dpt-deleted-target-route',
                targetDeviceId: 'dpt-target-comp',
                targetParameterId: 'threshold',
                gain: 0.5,
            },
        },
    }),
    createFixture({
        title: 'removeSidechainRoute refuses when live route gain diverged from captured snapshot',
        actionType: 'removeSidechainRoute',
        action: {
            type: 'removeSidechainRoute',
            payload: {
                sourceTrackId: SOURCE_TRACK_ID,
                targetTrackId: TARGET_TRACK_ID,
                routeId: ROUTE_ID,
                targetDeviceId: 'dpt-target-comp',
                targetParameterId: 'threshold',
                gain: 0.25,
            },
        },
    }),
    createFixture({
        title: 'reorderDevices refuses when live device chain topology diverged',
        actionType: 'reorderDevices',
        action: {
            type: 'reorderDevices',
            payload: {
                trackId: SOURCE_TRACK_ID,
                deviceId: COMPRESSOR_ID,
                targetIndex: 1,
                expectedBefore: DIVERGED_TOPOLOGY,
            },
        },
    }),
    createFixture({
        title: 'loadPreset refuses when live device chain topology diverged',
        actionType: 'loadPreset',
        action: {
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: SOURCE_TRACK_ID,
                expectedBefore: DIVERGED_TOPOLOGY,
                expectedFrozen: false,
                devices: [
                    {
                        id: 'dpt-preset-device',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        },
    }),
    createFixture({
        title: 'loadPreset refuses when track frozen state diverged from expectedFrozen',
        actionType: 'loadPreset',
        seed: { frozen: true },
        action: {
            type: 'loadPreset',
            payload: {
                presetId: 'fermenter-default',
                trackId: SOURCE_TRACK_ID,
                expectedBefore: MATCHING_TOPOLOGY,
                expectedFrozen: false,
                devices: [
                    {
                        id: 'dpt-preset-device',
                        name: 'Fermenter',
                        type: 'fermenter',
                        bypassed: false,
                        parameterValues: {},
                    },
                ],
            },
        },
    }),
    createFixture({
        title: 'restorePresetDeviceChain refuses when live device chain topology diverged',
        actionType: 'restorePresetDeviceChain',
        action: {
            type: 'restorePresetDeviceChain',
            payload: {
                trackId: SOURCE_TRACK_ID,
                expectedBefore: DIVERGED_TOPOLOGY,
                expectedFrozen: false,
                replacementDevices: [
                    {
                        id: 'dpt-restored-device',
                        name: 'Compressor',
                        type: 'builtin-compressor',
                        bypassed: false,
                        parameterValues: { 'comp-auto-makeup': 1, threshold: -12 },
                    },
                ],
            },
        },
    }),
];
