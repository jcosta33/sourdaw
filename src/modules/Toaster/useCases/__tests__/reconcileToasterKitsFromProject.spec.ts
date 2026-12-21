import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

type FixtureDevice = { id: string; type: string; deviceState: unknown };
type FixtureTracks = { tracks: { id: string; kind: string; devices: FixtureDevice[] }[] };

const mocks = vi.hoisted(() => ({
    trackStore: { value: undefined as FixtureTracks | undefined },
    resolveWriteTarget: vi.fn(),
    controls: { setParam: vi.fn(), setPadParam: vi.fn() },
    writeNative: vi.fn(),
    executeAppAction: vi.fn((_action: unknown, _options?: unknown) => Promise.resolve()),
}));

// Exhaustive over this spec's graph: the sweep reads `trackStore`, the preset
// route its eligibility answer, and nothing else from this barrel.
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: mocks.trackStore,
    resolveEligibleDeviceWriteTarget: mocks.resolveWriteTarget,
}));
// The engine doors the live replacement route pushes through. Both mocked so the
// assertions observe the push without a strip or a native session.
vi.mock('../getToasterControls', () => ({ getToasterControls: () => mocks.controls }));
vi.mock('../writeToasterParamsNatively', () => ({ writeToasterParamsNatively: mocks.writeNative }));
// The persistence subscriber commits through this door; captured so the
// data-loss case can read exactly what a local edit mirrored into the document.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: mocks.executeAppAction,
    // The real episodes object would dispatch through the real kernel; route it to the captured door.
    createUserAppActionRefusalEpisodes: () => ({
        execute: (_key: string, action: unknown, options?: unknown) => mocks.executeAppAction(action, options),
        end: vi.fn(),
        endAll: vi.fn(),
    }),
}));

import { createDefaultKit } from '../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import {
    defaultToasterState,
    pendingPadSelectionStore,
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    selectPad,
    toasterStore,
    updateKit,
    updatePad,
} from '../../stores/toasterStore';
import { getToasterPresetDeviceState } from '../getToasterPresetDeviceState';
import { initToasterKitPersistence } from '../initToasterKitPersistence';
import { reconcileToasterKitFromProject } from '../reconcileToasterKitFromProject';
import { reconcileToasterKitsFromProject } from '../reconcileToasterKitsFromProject';

const DEVICE_ID = 'toaster-peer-1';
const TRACK_ID = 'track-1';

/** A peer's kit: identical to the default except pad 3 is renamed. */
function peerChunk(): ReturnType<typeof toToasterKitState> {
    const kit = createDefaultKit();
    kit.pads[3] = { ...kit.pads[3]!, name: 'Rimshot' };
    return toToasterKitState(kit);
}

function projectWith(...devices: FixtureDevice[]): void {
    mocks.trackStore.value = { tracks: [{ id: TRACK_ID, kind: 'midi', devices }] };
}

function toasterDevice(deviceState: unknown): FixtureDevice {
    return { id: DEVICE_ID, type: 'toaster', deviceState };
}

function resolveSiblingOnlyWriteTarget(siblingId: string) {
    return (id: string) => {
        if (id === siblingId) {
            return { status: 'eligible', trackId: 'track-2', deviceId: siblingId };
        }
        return { status: 'ineligible' };
    };
}

type SetDeviceStateAction = {
    type: 'setDeviceState';
    payload: { state: { data: { kit: { pads: Array<{ name?: string; muted?: boolean }> } } } };
};

function isSetDeviceStateAction(value: unknown): value is SetDeviceStateAction {
    return typeof value === 'object' && value !== null && 'type' in value && value.type === 'setDeviceState';
}

describe('reconcileToasterKitsFromProject', () => {
    let stopPersistence: () => void;

    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        mocks.resolveWriteTarget.mockReturnValue({ status: 'eligible', trackId: TRACK_ID, deviceId: DEVICE_ID });
        mocks.trackStore.value = undefined;
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        // The persistence subscriber runs beside the sweep exactly as bootstrap
        // wires them: a reconciled kit is a store edit its committed map has
        // never seen, which is what the data-loss case reads back.
        stopPersistence = initToasterKitPersistence();
        registerToasterDevice(DEVICE_ID);
    });

    afterEach(() => {
        stopPersistence();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('reconciles a Master-only project change without replaying the kit', () => {
        const initial = createDefaultKit();
        projectWith(toasterDevice(toToasterKitState(initial)));
        reconcileToasterKitsFromProject();
        selectPad(DEVICE_ID, 3);
        const stateBefore = toasterStore.value?.[DEVICE_ID];
        const changed = { ...initial, masterGain: 0.42 };
        projectWith(toasterDevice(toToasterKitState(changed)));
        reconcileToasterKitsFromProject();
        expect(toasterStore.value?.[DEVICE_ID]).toMatchObject({ ...stateBefore, kit: changed, selectedPadIndex: 3 });
        expect(mocks.controls.setParam).toHaveBeenCalledExactlyOnceWith('master_gain', 0.42);
        expect(mocks.controls.setPadParam).not.toHaveBeenCalled();
        expect(mocks.writeNative).toHaveBeenCalledExactlyOnceWith({
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
            messages: [{ type: 'param', name: 'master_gain', value: 0.42 }],
        });
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('applies a peer-committed kit to the store and the ready engine', () => {
        projectWith(toasterDevice(peerChunk()));

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]?.kit.pads[3]?.name).toBe('Rimshot');
        // The live replacement route pushes both carriers: the worklet controls
        // and, additive on top, the native session.
        expect(mocks.controls.setPadParam).toHaveBeenCalled();
        expect(mocks.writeNative).toHaveBeenCalledTimes(1);
    });

    it('restores the effective default on chunk removal without resetting the selected pad or mirroring the default', () => {
        projectWith(toasterDevice(peerChunk()));
        reconcileToasterKitsFromProject();
        selectPad(DEVICE_ID, 3);
        mocks.writeNative.mockClear();
        mocks.controls.setPadParam.mockClear();

        projectWith(toasterDevice(undefined));
        reconcileToasterKitsFromProject();
        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]?.kit).toEqual(createDefaultKit());
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(3);
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(3, 'engine_type', expect.any(Number));
        expect(mocks.writeNative).toHaveBeenCalledTimes(1);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('restores legacy cymbal settings on factory kit undo and reapplies the articulations on redo', () => {
        const factory = getToasterPresetDeviceState('init');
        const replacement = () => reconcileToasterKitFromProject(DEVICE_ID, { committedReplacement: true });
        projectWith(toasterDevice(factory));
        replacement();
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(9, 'cymbal_articulation', 2);
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(10, 'cymbal_articulation', 1);

        mocks.controls.setPadParam.mockClear();
        projectWith(toasterDevice(undefined));
        replacement();
        expect(toasterStore.value?.[DEVICE_ID]?.kit).toEqual(createDefaultKit());
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(9, 'engine_type', 6);
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(10, 'engine_type', 6);
        expect(mocks.controls.setPadParam.mock.calls.some(([, name]) => name === 'cymbal_articulation')).toBe(false);

        mocks.controls.setPadParam.mockClear();
        projectWith(toasterDevice(factory));
        replacement();
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(9, 'cymbal_articulation', 2);
        expect(mocks.controls.setPadParam).toHaveBeenCalledWith(10, 'cymbal_articulation', 1);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('keeps an ordinary session edit across an unrelated sweep while the chunk stays absent', () => {
        projectWith(toasterDevice(undefined));
        reconcileToasterKitsFromProject();
        updatePad(DEVICE_ID, 3, { muted: true });
        const preview = toasterStore.value?.[DEVICE_ID]?.kit;

        projectWith(toasterDevice(undefined));
        reconcileToasterKitsFromProject();

        expect(preview?.pads[3]?.muted).toBe(true);
        expect(toasterStore.value?.[DEVICE_ID]?.kit).toBe(preview);
        expect(mocks.writeNative).not.toHaveBeenCalled();
    });

    it('accepts a peer morph and B edit without echoing the peer chunk', () => {
        const kit = createDefaultKit();
        const target = structuredClone(kit.patterns[0]!);
        target.id = 'B1';
        target.name = 'Pattern B1';
        target.tracks[0]!.steps[1]!.active = true;
        kit.patterns.push(target);
        kit.morph = { enabled: true, targetPatternId: 'B1', position: 0.5 };
        projectWith(toasterDevice(toToasterKitState(kit)));

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]?.kit.patterns[1]?.tracks[0]?.steps[1]?.active).toBe(true);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.morph).toEqual(kit.morph);
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('reconciles the owner type only', () => {
        projectWith(toasterDevice(peerChunk()), { id: 'levain-1', type: 'levain', deviceState: peerChunk() });

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]?.kit.pads[3]?.name).toBe('Rimshot');
        expect(mocks.writeNative).toHaveBeenCalledTimes(1);
    });

    it('skips a device the session has not loaded', () => {
        toasterStore.set({});
        projectWith(toasterDevice(peerChunk()));

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(mocks.writeNative).not.toHaveBeenCalled();
    });

    it('fences a queued kit edit when the factory replacement commits before device registration', () => {
        toasterStore.set({});
        updateKit(DEVICE_ID, { masterGain: 0 });
        const chunk = peerChunk();
        projectWith(toasterDevice(chunk));

        reconcileToasterKitFromProject(DEVICE_ID, { committedReplacement: true });
        registerToasterDevice(DEVICE_ID, fromToasterKitState(chunk));

        expect(toasterStore.value?.[DEVICE_ID]?.kit.masterGain).toBe(1);
        expect(mocks.writeNative).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ trackId: TRACK_ID, deviceId: DEVICE_ID })
        );
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    // The guard that makes the sweep affordable and loop-free: a change the
    // session's own persistence commit just wrote leaves the store object
    // untouched and pushes nothing — the kit the document holds is the kit the
    // store already holds.
    it('does not re-apply when the chunk already matches the store kit', () => {
        const kitBefore = toasterStore.value?.[DEVICE_ID]?.kit;
        if (!kitBefore) {
            throw new Error('store record must exist after registerToasterDevice');
        }
        projectWith(toasterDevice(toToasterKitState(kitBefore)));

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]?.kit).toBe(kitBefore);
        expect(mocks.controls.setParam).not.toHaveBeenCalled();
        expect(mocks.controls.setPadParam).not.toHaveBeenCalled();
        expect(mocks.writeNative).not.toHaveBeenCalled();
    });

    // #4764's data-loss shape: the peer's change lands while the device is
    // loaded, then the user edits an unrelated pad. The commit mirrors the whole
    // session store, so it carries the peer's key only if the reconciliation
    // applied it first — without that, this commit silently overwrites the
    // peer's pad name with the stale local one.
    it('carries the peer key in the next local edit’s commit', () => {
        projectWith(toasterDevice(peerChunk()));

        reconcileToasterKitsFromProject();
        updatePad(DEVICE_ID, 2, { muted: true });

        const commit = mocks.executeAppAction.mock.calls.map((call) => call[0]).findLast(isSetDeviceStateAction);
        if (!commit) {
            throw new Error('the local edit never committed a setDeviceState action');
        }
        const pads = commit.payload.state.data.kit.pads;
        expect(pads[3]?.name).toBe('Rimshot');
        expect(pads[2]?.muted).toBe(true);
    });

    it('disposes a registered Toaster when it leaves trackStore while preserving an active sibling Toaster', () => {
        const siblingId = 'toaster-peer-2';
        const siblingKit = createDefaultKit();
        siblingKit.masterGain = 0.77;
        registerToasterDevice(siblingId, siblingKit);
        mocks.trackStore.value = {
            tracks: [
                { id: TRACK_ID, kind: 'midi', devices: [] },
                {
                    id: 'track-2',
                    kind: 'midi',
                    devices: [{ id: siblingId, type: 'toaster', deviceState: toToasterKitState(siblingKit) }],
                },
            ],
        };

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);

        // Stale writes to the disposed id are refused and never reach a later re-registration.
        updateKit(DEVICE_ID, { swing: 0.9 });
        selectPad(DEVICE_ID, 4);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();

        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);
    });

    it('disposes a loading Toaster with a pending kit write when it leaves trackStore before registration', () => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        updateKit(DEVICE_ID, { swing: 0.85 });
        projectWith();

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();

        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);

        // Disposing again also refuses stale post-disposal kit writes before a subsequent registration.
        reconcileToasterKitsFromProject();
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        updateKit(DEVICE_ID, { swing: 0.9 });
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);
    });

    it('disposes a loading Toaster with a pending pad selection when it leaves trackStore before registration', () => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        selectPad(DEVICE_ID, 5);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBe(5);
        projectWith();

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();

        // Stale pad selections stay refused and never reach a subsequent registration.
        selectPad(DEVICE_ID, 4);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);
    });

    it('disposes registered and pending-write Toasters on an ineligible track while preserving an eligible sibling', () => {
        const siblingId = 'toaster-peer-2';
        const siblingKit = createDefaultKit();
        siblingKit.masterGain = 0.77;
        registerToasterDevice(siblingId, siblingKit);
        mocks.resolveWriteTarget.mockImplementation(resolveSiblingOnlyWriteTarget(siblingId));

        const vcaTrack = { id: TRACK_ID, kind: 'midi', devices: [toasterDevice(peerChunk())] };
        Object.defineProperty(vcaTrack, 'kind', { configurable: true, enumerable: true, value: 'vca' });
        mocks.trackStore.value = {
            tracks: [
                vcaTrack,
                {
                    id: 'track-2',
                    kind: 'midi',
                    devices: [{ id: siblingId, type: 'toaster', deviceState: toToasterKitState(siblingKit) }],
                },
            ],
        };

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);

        updateKit(DEVICE_ID, { swing: 0.9 });
        selectPad(DEVICE_ID, 4);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);

        // Cover a loading device holding only a pending kit write when its track becomes ineligible.
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        registerToasterDevice(siblingId, siblingKit);
        updateKit(DEVICE_ID, { swing: 0.85 });

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);
        updateKit(DEVICE_ID, { swing: 0.9 });
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);

        // Cover a loading device holding only a pending pad selection when its track becomes ineligible.
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        registerToasterDevice(siblingId, siblingKit);
        selectPad(DEVICE_ID, 5);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBe(5);

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);
        selectPad(DEVICE_ID, 4);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);
    });

    it('disposes registered and pending-write Toasters with a duplicate device id while preserving an eligible sibling', () => {
        const siblingId = 'toaster-peer-2';
        const siblingKit = createDefaultKit();
        siblingKit.masterGain = 0.77;
        registerToasterDevice(siblingId, siblingKit);
        mocks.resolveWriteTarget.mockImplementation(resolveSiblingOnlyWriteTarget(siblingId));
        mocks.trackStore.value = {
            tracks: [
                { id: TRACK_ID, kind: 'midi', devices: [toasterDevice(peerChunk())] },
                {
                    id: 'track-2',
                    kind: 'midi',
                    devices: [
                        toasterDevice(peerChunk()),
                        { id: siblingId, type: 'toaster', deviceState: toToasterKitState(siblingKit) },
                    ],
                },
            ],
        };

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);

        updateKit(DEVICE_ID, { swing: 0.9 });
        selectPad(DEVICE_ID, 4);
        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);

        // Cover a loading device holding only a pending kit write when its device id is duplicated.
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        registerToasterDevice(siblingId, siblingKit);
        updateKit(DEVICE_ID, { swing: 0.85 });

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);
        updateKit(DEVICE_ID, { swing: 0.9 });
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.kit.swing).toBe(defaultToasterState.kit.swing);

        // Cover a loading device holding only a pending pad selection when its device id is duplicated.
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        registerToasterDevice(siblingId, siblingKit);
        selectPad(DEVICE_ID, 5);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBe(5);

        reconcileToasterKitsFromProject();

        expect(toasterStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        expect(toasterStore.value?.[siblingId]?.kit.masterGain).toBe(0.77);
        selectPad(DEVICE_ID, 4);
        expect(pendingPadSelectionStore.value?.[DEVICE_ID]).toBeUndefined();
        registerToasterDevice(DEVICE_ID);
        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(defaultToasterState.selectedPadIndex);
    });
});
