import { describe, it, expect, beforeEach, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import { type BacteriaFactoryPatchAction } from '../../events/bacteriaAppActions';
import { BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION } from '../../models/BacteriaModAssignmentsState';
import {
    DEFAULT_PATCH,
    type BacteriaModAssignment,
    type BacteriaPatch,
    type BacteriaSnapshot,
} from '../../models/BacteriaPatch';
import { BACTERIA_SNAPSHOTS_STATE_VERSION } from '../../models/BacteriaSnapshotsState';
import {
    bacteriaStore,
    getBacteriaState,
    isBacteriaPatchHydrated,
    loadBacteriaPatch,
    setBacteriaParam,
    setBacteriaUiLevel,
    updateBacteriaMeters,
} from '../../stores/bacteriaStore';
import { bacteriaFactoryPatchPublication } from '../bacteriaParamBridge/bacteriaFactoryPatchPublication';
import { captureBacteriaSnapshot } from '../bacteriaParamBridge/captureBacteriaSnapshot';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';

// The routing push (#4756) resolves its write target and its engine door
// through the shared bridge dependency object. Mocking only that object
// keeps `pushBacteriaModAssignmentsToEngine`'s own real `inject()` resolution
// intact — the same pattern would apply to any other bridge use case this
// hydrator started calling — so the assertions below observe the one door a
// projected routing table has to reach, `updateDevicePatch`, without a live
// engine node.
const mocks = vi.hoisted(() => ({
    resolveEligibleDeviceWriteTarget: vi.fn(),
    updateDevicePatch: vi.fn(),
}));

vi.mock('../bacteriaParamBridge/bacteriaParamBridgeDependencies', () => ({
    bacteriaParamBridgeDependencies: {
        resolveEligibleDeviceWriteTarget: mocks.resolveEligibleDeviceWriteTarget,
        updateDevicePatch: mocks.updateDevicePatch,
    },
}));

vi.mock('../captureBacteriaDeviceIncarnation', () => ({
    captureBacteriaDeviceIncarnation: () => ({ isSameIncarnation: () => true }),
}));

const DEVICE_ID = 'bacteria-1';
const TRACK_ID = 't1';

function row(overrides: Partial<BacteriaModAssignment> = {}): BacteriaModAssignment {
    return { sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true, ...overrides };
}

function seedProjectDevice(
    parameterValues: Record<string, number> | undefined,
    type = 'bacteria',
    deviceState?: unknown
): void {
    trackStore.set({
        tracks: [
            {
                id: 't1',
                devices: [{ id: DEVICE_ID, type, parameterValues, deviceState }],
            },
        ],
    } as unknown as typeof trackStore.value);
}

describe('hydrateBacteriaPatchFromProject', () => {
    beforeEach(() => {
        bacteriaStore.set({});
        trackStore.set(null);
        mocks.resolveEligibleDeviceWriteTarget.mockReset().mockReturnValue({ status: 'ineligible' });
        mocks.updateDevicePatch.mockReset();
    });

    it('loads nondefault persisted parameters into an empty device store (#3673)', () => {
        // The audit's scenario: project truth holds mix=0.25 while the store
        // still answers with the default 1.
        seedProjectDevice({ mix: 0.25, outputGain: -3.5 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        const patch = getBacteriaState(DEVICE_ID).patch;
        expect(patch.mix).toBe(0.25);
        expect(patch.outputGain).toBe(-3.5);
        // Untouched fields keep the default.
        expect(patch.inputGain).toBe(DEFAULT_PATCH.inputGain);
    });

    it('decodes persisted per-band keys into the matching band slice', () => {
        seedProjectDevice({ band0_filterCutoff: 777, band1_drive: 60 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]?.filterCutoff).toBe(777);
        expect(getBacteriaState(DEVICE_ID).patch.bands[1]?.drive).toBe(60);
        expect(getBacteriaState(DEVICE_ID).patch.bands[2]?.filterCutoff).toBe(DEFAULT_PATCH.bands[2]?.filterCutoff);
    });

    it('decodes the bridge’s boolean 0/1 and enum index encodings, not raw numbers', () => {
        // bypass persists as 1/0; globalRouting 'parallel' is index 1 in the
        // routing table the encoder writes with.
        seedProjectDevice({ bypass: 1, globalRouting: 1, band0_distortionMode: 3, band0_mute: 1 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        const patch = getBacteriaState(DEVICE_ID).patch;
        expect(patch.bypass).toBe(true);
        expect(patch.globalRouting).toBe('parallel');
        expect(patch.bands[0]?.distortionMode).toBe('wavefold');
        expect(patch.bands[0]?.mute).toBe(true);
    });

    // A reopened project shows the body each band was saved with; -1 is None,
    // and so is no stored value at all, which is what an undo of a band's
    // first body leaves.
    it('decodes each band’s stored body index, and -1 or no value as no body', () => {
        seedProjectDevice({ band0_convolutionIr: 2, band1_convolutionIr: 3, band2_convolutionIr: 0 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        const bands = getBacteriaState(DEVICE_ID).patch.bands;
        expect(bands.slice(0, 3).map((band) => band.convolutionIr)).toEqual(['metal', 'spring', 'ceramic']);

        seedProjectDevice({ band0_convolutionIr: -1, band1_convolutionIr: 3, band2_convolutionIr: 0 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]?.convolutionIr).toBe('');

        seedProjectDevice({ band2_convolutionIr: 0 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(
            getBacteriaState(DEVICE_ID)
                .patch.bands.slice(0, 3)
                .map((band) => band.convolutionIr)
        ).toEqual(['', '', 'ceramic']);
    });

    it('leaves a band’s body alone when the stored value names no body index', () => {
        seedProjectDevice({ band0_convolutionIr: 1 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        seedProjectDevice({ band0_convolutionIr: 7 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        seedProjectDevice({ band0_convolutionIr: 1.5 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]?.convolutionIr).toBe('wood');
    });

    it('clamps a stored drive curve handle and reads a non-finite one as undrawn', () => {
        seedProjectDevice({
            band0_driveCurveDrawn: 1,
            band0_driveCurveX1: -0.5,
            band0_driveCurveY1: 0.8,
            band0_driveCurveX2: 0.25,
            band0_driveCurveY2: 0.9,
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.bands[0]).toMatchObject({
            driveCurveDrawn: true,
            driveCurveX1: -0.5,
            driveCurveY1: 0.8,
            driveCurveX2: 0.25,
            driveCurveY2: 0.9,
        });

        seedProjectDevice({
            band0_driveCurveDrawn: 1,
            band0_driveCurveX1: -5,
            band0_driveCurveY1: 5,
            band0_driveCurveX2: Number.NaN,
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]).toMatchObject({
            driveCurveDrawn: true,
            driveCurveX1: -1,
            driveCurveY1: 1,
            driveCurveX2: -0.21,
            driveCurveY2: 1,
        });
    });

    it('gives an undrawn band the starting handles, whatever it stores', () => {
        seedProjectDevice({
            band0_driveCurveDrawn: 0,
            band0_driveCurveX1: -0.5,
            band0_driveCurveY1: 0.8,
            band0_driveCurveX2: 0.25,
            band0_driveCurveY2: 0.9,
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.bands[0]).toMatchObject({
            driveCurveDrawn: false,
            driveCurveX1: 0.21,
            driveCurveY1: -1,
            driveCurveX2: -0.21,
            driveCurveY2: 1,
        });
    });

    it('leaves a field alone when the stored enum index is outside its table', () => {
        seedProjectDevice({ globalRouting: 99 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.globalRouting).toBe(DEFAULT_PATCH.globalRouting);
    });

    it('follows a project change made without the panel setter', () => {
        // The inbound projection the bridge specs never covered: a command,
        // undo, or collaborator write updates project truth; the store must
        // follow on the next hydration without any panel setter call.
        seedProjectDevice({ mix: 0.25 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        setBacteriaParam(DEVICE_ID, 'mix', 0.9);
        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.9);

        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: DEVICE_ID, type: 'bacteria', parameterValues: { mix: 0.4 } }],
                },
            ],
        } as unknown as typeof trackStore.value);
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.4);
    });

    it('ignores records for other devices and non-bacteria devices', () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        { id: 'other', type: 'bacteria', parameterValues: { mix: 0.1 } },
                        { id: DEVICE_ID, type: 'fermenter', parameterValues: { mix: 0.2 } },
                    ],
                },
            ],
        } as unknown as typeof trackStore.value);

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(DEFAULT_PATCH.mix);
        // The other device's record is not this hydrator's business.
        expect(bacteriaStore.value?.other).toBeUndefined();
    });

    it('writes nothing when the record matches the current patch', () => {
        seedProjectDevice({ mix: DEFAULT_PATCH.mix });
        const before = bacteriaStore.value;

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        // Referential stability of untouched instances keeps subscribers from
        // re-rendering on a no-op hydration.
        expect(bacteriaStore.value).toBe(before);
    });

    it('preserves patch metadata the engine never persists', () => {
        const metadataPatch: BacteriaPatch = {
            ...DEFAULT_PATCH,
            name: 'My patch',
            snapshots: [{ id: 'A', name: 'Corner', paramValues: { mix: 0.5 } }],
        };
        loadBacteriaPatch(DEVICE_ID, metadataPatch);
        seedProjectDevice({ mix: 0.25 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        const patch: BacteriaPatch = getBacteriaState(DEVICE_ID).patch;
        expect(patch.name).toBe('My patch');
        expect(patch.snapshots).toEqual(metadataPatch.snapshots);
        expect(patch.mix).toBe(0.25);
    });

    it('projects the routing table from the deviceState chunk onto an empty store table (#4756)', () => {
        const r1 = row();
        setBacteriaUiLevel(DEVICE_ID, 1);
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([]);
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [r1] },
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([r1]);
    });

    it('projects the routing table even when parameterValues is absent', () => {
        const r1 = row();
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [r1] },
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([r1]);
    });

    it('leaves the routing table untouched when the chunk is absent', () => {
        const r1 = row();
        loadBacteriaPatch(DEVICE_ID, { ...DEFAULT_PATCH, modAssignments: [r1] });
        seedProjectDevice({ mix: 0.5 });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([r1]);
    });

    it('pushes a projected routing table to the live engine for an eligible target (#4756)', () => {
        const rowA = row({ sourceId: 'macro1', targetParam: 'band1_filterCutoff', bipolar: false });
        const rowB = row({ sourceId: 'lfo1', targetParam: 'band0_drive' });
        loadBacteriaPatch(DEVICE_ID, { ...DEFAULT_PATCH, modAssignments: [rowA] });
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [rowB] },
        });
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([rowB]);
        expect(mocks.updateDevicePatch).toHaveBeenCalledExactlyOnceWith(TRACK_ID, DEVICE_ID, {
            modAssignments: [{ sourceId: 0, targetParam: 16, amount: 50 }],
        });
    });

    it('does not push when the store table already equals the chunk', () => {
        const rowB = row();
        loadBacteriaPatch(DEVICE_ID, { ...DEFAULT_PATCH, modAssignments: [rowB] });
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [rowB] },
        });
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(mocks.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('takes a projected table into the store but pushes nothing for an ineligible target', () => {
        const rowB = row();
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [rowB] },
        });
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({ status: 'ineligible' });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([rowB]);
        expect(mocks.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('projects morph snapshots from deviceState even when parameterValues is absent', () => {
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.15, band0_drive: 12 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.85, band0_drive: 88 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.35, band0_drive: 42 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.75, band0_drive: 95 } },
        ];
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: savedSnapshots },
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(savedSnapshots);
        expect(mocks.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('preserves existing snapshots when the deviceState chunk omits or malforms snapshots', () => {
        const existingSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.5 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        loadBacteriaPatch(DEVICE_ID, { ...DEFAULT_PATCH, snapshots: existingSnapshots });

        seedProjectDevice({ mix: 0.4 }, 'bacteria', {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [row()] },
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(existingSnapshots);

        seedProjectDevice({ mix: 0.4 }, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: 'malformed' },
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(existingSnapshots);
    });

    it('keeps a held factory publication matched across snapshot-only changes and stops matching on routing changes', () => {
        const routed = row({ sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false });
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        const movedSnapshots = savedSnapshots.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.9 } } : snapshot
        );
        const routedChunk = {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [routed], snapshots: savedSnapshots },
        };
        const parameters = { mix: 0.25, bandCount: 1 };
        const payload: BacteriaFactoryPatchAction['payload'] = {
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
            deviceIds: [DEVICE_ID],
            label: 'Load Bitcrush Cascade',
            before: { name: 'Init', deviceState: routedChunk, parameterValues: parameters },
            after: { name: 'Bitcrush Cascade', deviceState: routedChunk, parameterValues: parameters },
            deviceStateDataKeys: ['modAssignments'],
        };
        loadBacteriaPatch(DEVICE_ID, {
            ...DEFAULT_PATCH,
            name: 'Init',
            modAssignments: [routed],
            snapshots: savedSnapshots,
        });
        seedProjectDevice(parameters, 'bacteria', routedChunk);
        bacteriaFactoryPatchPublication.hold(payload);
        try {
            seedProjectDevice(parameters, 'bacteria', {
                ...routedChunk,
                data: { ...routedChunk.data, snapshots: movedSnapshots },
            });
            const storeBefore = bacteriaStore.value;
            hydrateBacteriaPatchFromProject(DEVICE_ID);
            expect(bacteriaStore.value).toBe(storeBefore);
            expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(savedSnapshots);

            const nextRows = [row({ sourceId: 'lfo1', targetParam: 'mix', amount: 0.7, bipolar: true })];
            seedProjectDevice(parameters, 'bacteria', {
                ...routedChunk,
                data: { ...routedChunk.data, modAssignments: nextRows, snapshots: movedSnapshots },
            });
            hydrateBacteriaPatchFromProject(DEVICE_ID);
            expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual(nextRows);
            expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(movedSnapshots);
        } finally {
            bacteriaFactoryPatchPublication.release(payload);
        }
    });

    it('matches a held legacy six-key factory publication on the owner-owned field only', () => {
        const routed = row({ sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false });
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        const movedSnapshots = savedSnapshots.map((snapshot, index) =>
            index === 0 ? { ...snapshot, paramValues: { mix: 0.9 } } : snapshot
        );
        const routedChunk = {
            version: BACTERIA_MOD_ASSIGNMENTS_STATE_VERSION,
            data: { modAssignments: [routed] },
        };
        const parameters = { mix: 0.25, bandCount: 1 };
        const legacyPayload: BacteriaFactoryPatchAction['payload'] = {
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
            deviceIds: [DEVICE_ID],
            label: 'Load Bitcrush Cascade',
            before: { name: 'Init', deviceState: routedChunk, parameterValues: parameters },
            after: { name: 'Bitcrush Cascade', deviceState: routedChunk, parameterValues: parameters },
        };
        const seededDevice = () => {
            const device = trackStore.value?.tracks[0]?.devices[0];
            if (!device) {
                throw new Error('Expected the seeded Bacteria device');
            }
            return device;
        };
        seedProjectDevice(parameters, 'bacteria', {
            ...routedChunk,
            data: { ...routedChunk.data, snapshots: savedSnapshots },
        });
        bacteriaFactoryPatchPublication.hold(legacyPayload);
        try {
            expect(bacteriaFactoryPatchPublication.matches(seededDevice())).toBe(true);

            seedProjectDevice(parameters, 'bacteria', {
                ...routedChunk,
                data: { ...routedChunk.data, snapshots: movedSnapshots },
            });
            expect(bacteriaFactoryPatchPublication.matches(seededDevice())).toBe(true);

            seedProjectDevice(parameters, 'bacteria', {
                ...routedChunk,
                data: { ...routedChunk.data, modAssignments: [{ ...routed, amount: 0.8 }], snapshots: movedSnapshots },
            });
            expect(bacteriaFactoryPatchPublication.matches(seededDevice())).toBe(false);
        } finally {
            bacteriaFactoryPatchPublication.release(legacyPayload);
        }
    });

    it('returns an already-hydrated device to default corners when its snapshots chunk is removed or malformed', () => {
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.15, band0_drive: 12 } },
            ...DEFAULT_PATCH.snapshots.slice(1),
        ];
        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: savedSnapshots },
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(savedSnapshots);

        seedProjectDevice(undefined, 'bacteria', { version: BACTERIA_SNAPSHOTS_STATE_VERSION, data: {} });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(DEFAULT_PATCH.snapshots);

        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: savedSnapshots },
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(savedSnapshots);

        seedProjectDevice(undefined, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { snapshots: 'malformed' },
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(DEFAULT_PATCH.snapshots);
    });

    it('hydrates coexisting modAssignments and snapshots together and stays referentially stable on repeat', () => {
        const savedRow = row({ sourceId: 'macro2', targetParam: 'mix', amount: 0.3, bipolar: false });
        const savedSnapshots: BacteriaSnapshot[] = [
            { id: 'A', name: 'A', paramValues: { mix: 0.2 } },
            { id: 'B', name: 'B', paramValues: { mix: 0.8 } },
            { id: 'C', name: 'C', paramValues: { mix: 0.4 } },
            { id: 'D', name: 'D', paramValues: { mix: 0.6 } },
        ];
        seedProjectDevice({ mix: 0.55 }, 'bacteria', {
            version: BACTERIA_SNAPSHOTS_STATE_VERSION,
            data: { modAssignments: [savedRow], snapshots: savedSnapshots },
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        const afterFirst = bacteriaStore.value;
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([savedRow]);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots).toEqual(savedSnapshots);

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(bacteriaStore.value).toBe(afterFirst);
    });

    it('marks a store-present device as hydrated even when patch equals defaults', () => {
        seedProjectDevice({}, 'bacteria');
        setBacteriaUiLevel(DEVICE_ID, 2);
        expect(isBacteriaPatchHydrated(DEVICE_ID)).toBe(false);

        hydrateBacteriaPatchFromProject(DEVICE_ID);

        expect(isBacteriaPatchHydrated(DEVICE_ID)).toBe(true);
    });

    it('marks a store-absent default device as hydrated so pre-rAF knob edits survive captureBacteriaSnapshot', () => {
        seedProjectDevice({ mix: DEFAULT_PATCH.mix }, 'bacteria');
        expect(bacteriaStore.value).toEqual({});
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(isBacteriaPatchHydrated(DEVICE_ID)).toBe(true);

        setBacteriaParam(DEVICE_ID, 'mix', 0.25);
        captureBacteriaSnapshot(DEVICE_ID, 0);

        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.25);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots[0]?.paramValues.mix).toBe(0.25);
    });

    it('keeps a clean default device hydrated across another device meter ticks before pre-rAF edit and capture', () => {
        const OTHER_DEVICE = 'bacteria-other';
        updateBacteriaMeters(OTHER_DEVICE, -18, -18);
        seedProjectDevice({ mix: DEFAULT_PATCH.mix }, 'bacteria');
        mocks.resolveEligibleDeviceWriteTarget.mockReturnValue({
            status: 'eligible',
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
        });

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(isBacteriaPatchHydrated(DEVICE_ID)).toBe(true);

        updateBacteriaMeters(OTHER_DEVICE, -12, -12);
        expect(isBacteriaPatchHydrated(DEVICE_ID)).toBe(true);

        setBacteriaParam(DEVICE_ID, 'mix', 0.25);
        captureBacteriaSnapshot(DEVICE_ID, 0);

        expect(getBacteriaState(DEVICE_ID).patch.mix).toBe(0.25);
        expect(getBacteriaState(DEVICE_ID).patch.snapshots[0]?.paramValues.mix).toBe(0.25);
    });
});
