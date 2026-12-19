import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { undo, redo } from '#/modules/Command/useCases';
import { resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';

import { createPatchWriteHarness } from '../../__tests__/patchWriteHarness';
import { getFermenterState } from '../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../applyFermenterMacroMapping';
import { commitFermenterPatch } from '../commitFermenterPatch';
import { beginFermenterMacroGesture } from '../beginFermenterMacroGesture';
import { mapFermenterPatchToDspPatch } from '../fermenterParamBridge/mapFermenterPatchToDspPatch';
import { hydrateFermenterFromProject } from '../hydrateFermenterFromProject';

describe('Fermenter atomic macro pointer gesture', () => {
    const harness = createPatchWriteHarness();
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        await harness.setup();
        hydrateFermenterFromProject('d1');
    });
    afterEach(() => harness.teardown());

    it('previews paired targets without project writes and commits one reversible edit', async () => {
        const original = harness.patch();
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
        expect(await session?.commit()).toBe(true);
        expect(harness.patch()).toEqual(expected);
        await undo();
        expect(harness.patch()).toEqual(original);
        await redo();
        expect(harness.patch()).toEqual(expected);
        expect(await session?.commit()).toBe(false);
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
        expect(await session?.commit()).toBe(false);
        expect(harness.patch()).toEqual(replacement);
        const restored = harness.updateDevicePatch.mock.lastCall?.[2];
        expect(restored).toHaveProperty('cutoff', 1234);
    });

    it('refuses and does not restore into a frozen owner', async () => {
        const session = beginFermenterMacroGesture('d1');
        session?.preview(0.1, 0.9);
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => (track.id === 't1' ? { ...track, frozen: true } : track)),
        });
        harness.updateDevicePatch.mockClear();
        expect(await session?.commit()).toBe(false);
        expect(harness.updateDevicePatch).not.toHaveBeenCalled();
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
        expect(await session?.commit()).toBe(true);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch: mapped }));
        expect(undoHistoryStore.value).toEqual(beforeHistory);
        await harness.frame();
        expect(harness.updateDevicePatch).toHaveBeenCalledTimes(2);
    });
    it('refuses a same-ID device after its project identity is replaced', async () => {
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.1, 0.9)).toBe(true);
        await harness.frame();
        harness.updateDevicePatch.mockClear();
        resetCrdtProjectAuthority('Replacement project');
        expect(await session?.commit()).toBe(false);
        expect(harness.updateDevicePatch).not.toHaveBeenCalled();
    });
});
