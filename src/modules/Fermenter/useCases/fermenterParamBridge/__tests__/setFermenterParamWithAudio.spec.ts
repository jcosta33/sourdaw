import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';

import { createPatchWriteHarness } from '../../../__tests__/patchWriteHarness';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { getFermenterState, loadFermenterPatch } from '../../../stores/fermenterStore';
import { cancelPendingFermenterParam } from '../cancelPendingFermenterParam';
import { setFermenterParamWithAudio } from '../setFermenterParamWithAudio';

const harness = createPatchWriteHarness();
describe('setFermenterParamWithAudio', () => {
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        await harness.setup();
    });
    afterEach(() => harness.teardown());

    it('updates the panel with the TS key and commits its DSP translation through the patch action', async () => {
        setFermenterParamWithAudio('d1', 'filterCutoff', 777);
        expect(getFermenterState('d1').patch.filterCutoff).toBe(777);
        await harness.frame();
        expect(harness.patch().filterCutoff).toBe(777);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toHaveProperty('cutoff', 777);
    });

    it('cancels only the selected device parameter while other pending values and devices still commit', async () => {
        setFermenterParamWithAudio('d1', 'filterModel', 4);
        setFermenterParamWithAudio('d1', 'filterMode', 2);
        setFermenterParamWithAudio('d2', 'filterModel', 3);
        cancelPendingFermenterParam('d1', 'filterModel');
        await harness.frame();
        expect(harness.patch('d1').filterModel).toBe(0);
        expect(harness.patch('d1').filterMode).toBe(2);
        expect(harness.patch('d2').filterModel).toBe(3);
        expect(
            harness.updateDevicePatch.mock.calls.map((call) => [call[1], call[2].filter_model, call[2].filter_mode])
        ).toEqual([
            ['d1', 0, 2],
            ['d2', 3, 0],
        ]);
    });

    it('resolves the descriptor range before mapping so panel, raw project and DSP receive the same number', async () => {
        setFermenterParamWithAudio('d1', 'filterCutoff', 99999);
        expect(getFermenterState('d1').patch.filterCutoff).toBe(20000);
        await harness.frame();
        expect(harness.patch().filterCutoff).toBe(20000);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toHaveProperty('cutoff', 20000);
    });

    async function seedActiveLayerState(numLayers: number, activeLayer: number): Promise<void> {
        setFermenterParamWithAudio('d1', 'numLayers', numLayers);
        setFermenterParamWithAudio('d1', 'activeLayer', activeLayer);
        await harness.frame();
        harness.updateDevicePatch.mockClear();
    }

    it('retargets activeLayer to 0 when numLayers decreases from 2 to 1 with layer 2 active', async () => {
        await seedActiveLayerState(2, 1);
        setFermenterParamWithAudio('d1', 'numLayers', 1);
        expect(getFermenterState('d1').patch.numLayers).toBe(1);
        expect(getFermenterState('d1').patch.activeLayer).toBe(0);
        await harness.frame();
        expect(harness.patch().numLayers).toBe(1);
        expect(harness.patch().activeLayer).toBe(0);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toMatchObject({
            num_layers: 1,
            active_layer: 0,
        });
    });

    it.each([0, 1])('preserves activeLayer %i when decreasing numLayers from 3 to 2', async (activeLayer) => {
        await seedActiveLayerState(3, activeLayer);
        setFermenterParamWithAudio('d1', 'numLayers', 2);
        expect(getFermenterState('d1').patch.numLayers).toBe(2);
        expect(getFermenterState('d1').patch.activeLayer).toBe(activeLayer);
        await harness.frame();
        expect(harness.patch().numLayers).toBe(2);
        expect(harness.patch().activeLayer).toBe(activeLayer);
        expect(harness.updateDevicePatch.mock.lastCall?.[2]).toMatchObject({
            num_layers: 2,
            active_layer: activeLayer,
        });
    });

    it('steps activeLayer down from 3 to 0 as numLayers decreases 4 -> 3 -> 2 -> 1', async () => {
        await seedActiveLayerState(4, 3);
        for (const numLayers of [3, 2, 1]) {
            setFermenterParamWithAudio('d1', 'numLayers', numLayers);
            expect(getFermenterState('d1').patch.numLayers).toBe(numLayers);
            expect(getFermenterState('d1').patch.activeLayer).toBe(numLayers - 1);
            await harness.frame();
            expect(harness.patch().numLayers).toBe(numLayers);
            expect(harness.patch().activeLayer).toBe(numLayers - 1);
        }
    });

    it('leaves activeLayer at 0 when increasing numLayers back from 1 to 2 after retargeting', async () => {
        await seedActiveLayerState(2, 1);
        setFermenterParamWithAudio('d1', 'numLayers', 1);
        await harness.frame();
        setFermenterParamWithAudio('d1', 'numLayers', 2);
        expect(getFermenterState('d1').patch.numLayers).toBe(2);
        expect(getFermenterState('d1').patch.activeLayer).toBe(0);
        await harness.frame();
        expect(harness.patch().numLayers).toBe(2);
        expect(harness.patch().activeLayer).toBe(0);
    });

    it.each([0, 1.6])('clamps activeLayer to 0 for out-of-range or fractional numLayers %s', async (rawNumLayers) => {
        await seedActiveLayerState(2, 1);
        setFermenterParamWithAudio('d1', 'numLayers', rawNumLayers);
        expect(getFermenterState('d1').patch.activeLayer).toBe(0);
        await harness.frame();
        expect(harness.patch().activeLayer).toBe(0);
    });

    it('leaves an already-inactive activeLayer unchanged when updating an unrelated parameter', async () => {
        loadFermenterPatch('d1', { ...DEFAULT_PATCH, numLayers: 1, activeLayer: 1 });
        setFermenterParamWithAudio('d1', 'filterCutoff', 1234);
        expect(getFermenterState('d1').patch.numLayers).toBe(1);
        expect(getFermenterState('d1').patch.activeLayer).toBe(1);
        expect(getFermenterState('d1').patch.filterCutoff).toBe(1234);
        await harness.frame();
        expect(harness.patch().numLayers).toBe(1);
        expect(harness.patch().activeLayer).toBe(1);
        expect(harness.patch().filterCutoff).toBe(1234);
    });
});
