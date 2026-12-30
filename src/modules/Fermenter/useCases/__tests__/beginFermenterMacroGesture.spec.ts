import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';

import { createPatchWriteHarness } from '../../__tests__/patchWriteHarness';
import { getFermenterState } from '../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../applyFermenterMacroMapping';
import { beginFermenterMacroGesture } from '../beginFermenterMacroGesture';
import { commitFermenterPatch } from '../commitFermenterPatch';
import { hydrateFermenterFromProject } from '../hydrateFermenterFromProject';

describe('Fermenter continuous macro pointer gesture', () => {
    const harness = createPatchWriteHarness();
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        await harness.setup();
        hydrateFermenterFromProject('d1');
    });
    afterEach(() => harness.teardown());

    function withPair(x: number, y: number) {
        return applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: harness.patch(), index: 0, value: x }),
            index: 1,
            value: y,
        });
    }

    it('writes both axes to the project on each sample, outside history', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');
        expect(session).not.toBeNull();

        expect(session?.preview(0.2, 0.8)).toBe(true);
        const first = withPair(0.2, 0.8);
        expect(getFermenterState('d1').patch).toEqual(first);
        expect(harness.patch()).toEqual(original);
        await harness.frame();
        expect(harness.patch()).toEqual(first);
        expect(undoHistoryStore.value).toEqual(history);

        expect(session?.preview(0.3, 0.7)).toBe(true);
        const second = withPair(0.3, 0.7);
        await harness.frame();
        expect(harness.patch()).toEqual(second);
        expect(undoHistoryStore.value).toEqual(history);

        expect(session?.commit()).toBe(true);
        await harness.frame();
        expect(harness.patch()).toEqual(second);
        expect(undoHistoryStore.value).toEqual(history);
        expect(session?.commit()).toBe(false);
    });

    it('writes nothing for a press that has not moved', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const [x, y] = original.macros;
        const session = beginFermenterMacroGesture('d1');

        expect(session?.preview(x, y)).toBe(true);
        expect(session?.commit()).toBe(true);
        await harness.frame();

        expect(harness.patch()).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it('cancels by returning the whole gesture to the patch it held, outside history', async () => {
        const original = harness.patch();
        const history = undoHistoryStore.value;
        const session = beginFermenterMacroGesture('d1');

        expect(session?.preview(0.2, 0.8)).toBe(true);
        await harness.frame();
        expect(harness.patch()).not.toEqual(original);

        session?.cancel();
        await harness.frame();

        expect(getFermenterState('d1').patch).toEqual(original);
        expect(harness.patch()).toEqual(original);
        expect(undoHistoryStore.value).toEqual(history);
        expect(session?.preview(0.3, 0.7)).toBe(false);
    });

    it('keeps a patch field another edit changed after the last sample', async () => {
        const original = harness.patch();
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.2, 0.8)).toBe(true);
        await harness.frame();

        const peerPatch = { ...harness.patch(), name: 'Peer edit', lfoRate: 3.25 };
        expect(await commitFermenterPatch({ deviceId: 'd1', patch: peerPatch, label: 'Peer edit' })).toBe(true);
        hydrateFermenterFromProject('d1');

        session?.cancel();
        await harness.frame();

        const reverted = harness.patch();
        expect(reverted.name).toBe('Peer edit');
        expect(reverted.lfoRate).toBe(3.25);
        expect(reverted.macros).toEqual(original.macros);
        expect(reverted.filterCutoff).toBe(original.filterCutoff);
        expect(reverted.lfoFilterAmount).toBe(original.lfoFilterAmount);
    });

    it('refuses a sample and reports the drag unfinished once its track is frozen', async () => {
        const session = beginFermenterMacroGesture('d1');
        expect(session?.preview(0.2, 0.8)).toBe(true);
        await harness.frame();
        const written = harness.patch();
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => (track.id === 't1' ? { ...track, frozen: true } : track)),
        });

        expect(session?.preview(0.3, 0.7)).toBe(false);
        expect(session?.commit()).toBe(false);
        await harness.frame();

        expect(harness.patch()).toEqual(written);
    });
});
