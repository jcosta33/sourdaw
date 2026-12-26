import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    captureProjectIdentity,
    getCrdtDoc,
    mutateCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { createPatchWriteHarness } from '../../__tests__/patchWriteHarness';
import { getFermenterState } from '../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../applyFermenterMacroMapping';
import { beginFermenterMacroGesture } from '../beginFermenterMacroGesture';
import { commitFermenterPatch } from '../commitFermenterPatch';
import { mapFermenterPatchToDspPatch } from '../fermenterParamBridge/mapFermenterPatchToDspPatch';
import { hydrateFermenterFromProject } from '../hydrateFermenterFromProject';
import { readFermenterPatchOwner } from '../readFermenterPatchOwner';

describe('Fermenter atomic macro pointer gesture', () => {
    const harness = createPatchWriteHarness();
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        await harness.setup();
        hydrateFermenterFromProject('d1');
    });
    afterEach(() => harness.teardown());

    it('previews paired targets without project writes and writes them once, outside history', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');
        expect(session).not.toBeNull();
        expect(session?.preview(0.2, 0.8)).toBe(true);
        expect(session?.preview(0.3, 0.7)).toBe(true);
        const expected = applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: original, index: 0, value: 0.3 }),
            index: 1,
            value: 0.7,
        });
        expect(harness.patch()).toEqual(original);
        expect(getFermenterState('d1').patch).toEqual(original);
        await harness.frame();
        const expectedDsp = mapFermenterPatchToDspPatch({ patch: expected });
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(expectedDsp);
        expect(session?.commit()).toBe(true);
        await harness.frame();
        expect(harness.patch()).toEqual(expected);
        expect(undoHistoryStore.value).toEqual(history);
        expect(session?.commit()).toBe(false);
    });

    it('restores a delivered runtime snapshot on cancellation without committing', async () => {
        const original = harness.patch();
        const session = beginFermenterMacroGesture('d1');
        session?.preview(0.1, 0.9);
        await harness.frame();
        session?.preview(0.9, 0.1);
        session?.cancel();
        const originalDsp = mapFermenterPatchToDspPatch({ patch: original });
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(originalDsp);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledTimes(2);
        expect(harness.patch()).toEqual(original);
        expect(session?.preview(0.9, 0.1)).toBe(false);
    });
    it('refuses a stale release after a competing patch and restores latest project values', async () => {
        const session = beginFermenterMacroGesture('d1');
        session?.preview(0.1, 0.9);
        await harness.frame();
        const replacement = { ...harness.patch(), filterCutoff: 1234 };
        expect(await commitFermenterPatch({ deviceId: 'd1', patch: replacement, label: 'Competing edit' })).toBe(true);
        expect(session?.commit()).toBe(false);
        expect(harness.patch()).toEqual(replacement);
        const restored = harness.updateDevicePatch.mock.lastCall?.[2];
        expect(restored).toHaveProperty('cutoff', 1234);
    });

    it('ends a drag when the project leaves the values its predecessor wrote while it was held', async () => {
        const before = trackStore.value!;
        const first = beginFermenterMacroGesture('d1');
        first?.preview(0.1, 0.9);
        expect(first?.commit()).toBe(true);
        const second = beginFermenterMacroGesture('d1');
        await harness.frame();
        const written = harness.patch();

        // No panel here to reload the store, so only the project goes back.
        trackStore.set(before);
        flushAutomergeStorageWrites();
        expect(getFermenterState('d1').patch).toEqual(written);

        expect(second?.commit()).toBe(false);
    });

    it('does not restore or commit a delivered preview into a frozen owner', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();
        const preview = applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: original, index: 0, value: 0.1 }),
            index: 1,
            value: 0.9,
        });
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch: preview }));
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => (track.id === 't1' ? { ...track, frozen: true } : track)),
        });
        harness.updateDevicePatch.mockClear();
        expect(session?.commit()).toBe(false);
        await harness.frame();
        expect(harness.updateDevicePatch).not.toHaveBeenCalled();
        expect(harness.patch()).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('gives an equal-value replacement device its own project patch, not the preview', async () => {
        const identity = captureProjectIdentity();
        const owner = readFermenterPatchOwner('d1');
        expect(owner).not.toBeNull();
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledOnce();
        const state = structuredClone(trackStore.value);
        if (!state) {
            throw new Error('Expected tracks');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === 't1' ? { ...track, devices: track.devices.filter((device) => device.id !== 'd1') } : track
            ),
        });
        flushAutomergeStorageWrites();
        trackStore.set(state);
        flushAutomergeStorageWrites();
        expect(captureProjectIdentity()).toEqual(identity);
        expect(readFermenterPatchOwner('d1')).not.toBeNull();
        expect(readFermenterPatchOwner('d1')).not.toBe(owner);
        harness.updateDevicePatch.mockClear();
        expect(session?.commit()).toBe(false);
        session?.cancel();
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledExactlyOnceWith(
            't1',
            'd1',
            mapFermenterPatchToDspPatch({ patch: original })
        );
        expect(harness.patch()).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('preserves disjoint peer fields through the release write', async () => {
        const original = harness.patch();
        const owner = readFermenterPatchOwner('d1');
        expect(owner).not.toBeNull();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.3, 0.7)).toBe(true);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledOnce();
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (doc) => {
                const track = doc.tracks.tracks.find((candidate) => candidate.id === 't1');
                const device = track?.devices.find((candidate) => candidate.id === 'd1');
                if (!track || !device) {
                    throw new Error('Expected target device');
                }
                track.name = 'Peer track';
                track.gain = 0.37;
                device.name = 'Peer Fermenter';
            },
        });
        trackStore.hydrate();
        const expectPeerFields = (): void => {
            const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
            const track = doc?.tracks.tracks.find((candidate) => candidate.id === 't1');
            expect(track?.name).toBe('Peer track');
            expect(track?.gain).toBe(0.37);
            expect(track?.devices.find((device) => device.id === 'd1')?.name).toBe('Peer Fermenter');
            expect(readFermenterPatchOwner('d1')).toBe(owner);
        };
        expectPeerFields();
        expect(harness.patch()).toEqual(original);
        const expected = applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: original, index: 0, value: 0.3 }),
            index: 1,
            value: 0.7,
        });
        expect(session?.commit()).toBe(true);
        await harness.frame();
        expect(harness.patch()).toEqual(expected);
        expect(undoHistoryStore.value).toEqual(history);
        expectPeerFields();
    });
    it('restores a delivered preview when release cancels a pending return to the exact baseline', async () => {
        const mapped = applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: harness.patch(), index: 0, value: 0.5 }),
            index: 1,
            value: 0.5,
        });
        expect(await commitFermenterPatch({ deviceId: 'd1', patch: mapped, label: 'Mapped baseline' })).toBe(true);
        hydrateFermenterFromProject('d1');
        const beforeHistory = undoHistoryStore.value;
        harness.updateDevicePatch.mockClear();
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledOnce();
        expect(session?.preview(0.5, 0.5)).toBe(true);
        expect(session?.commit()).toBe(true);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch: mapped }));
        expect(undoHistoryStore.value).toEqual(beforeHistory);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledTimes(2);
    });
    it.each([0, 1] as const)('sends a drag along macro %s alone to the engine and the project', async (axis) => {
        const [startX, startY] = harness.patch().macros;
        const pair: [number, number] = [startX, startY];
        pair[axis] = 0.8;
        const session = beginFermenterMacroGesture('d1');

        expect(session?.preview(...pair)).toBe(true);
        await harness.frame();
        const previewed = getFermenterState('d1').patch;
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).not.toEqual(
            mapFermenterPatchToDspPatch({ patch: previewed })
        );
        expect(session?.commit()).toBe(true);
        await harness.frame();

        expect(harness.patch().macros.slice(0, 2)).toEqual(pair);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(
            mapFermenterPatchToDspPatch({ patch: harness.patch() })
        );
    });

    it('writes nothing when both values are the ones the drag started from', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const [x, y] = original.macros;
        const session = beginFermenterMacroGesture('d1');

        expect(session?.preview(x, y)).toBe(true);
        expect(session?.commit()).toBe(true);
        await harness.frame();

        expect(harness.patch()).toEqual(original);
        expect(getFermenterState('d1').patch).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
        expect(harness.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('takes a delivered preview back when the release returns to where the drag started', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const [x, y] = original.macros;
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();

        expect(session?.preview(x, y)).toBe(true);
        expect(session?.commit()).toBe(true);
        await harness.frame();

        const originalDsp = mapFermenterPatchToDspPatch({ patch: original });
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(originalDsp);
        expect(harness.updateDevicePatch).toHaveBeenCalledTimes(2);
        expect(harness.patch()).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('refuses a same-ID device after its project identity is replaced', async () => {
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();
        harness.updateDevicePatch.mockClear();
        resetCrdtProjectAuthority('Replacement project');
        expect(session?.commit()).toBe(false);
        expect(harness.updateDevicePatch).not.toHaveBeenCalled();
    });
});
