import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    selectPad,
    toasterStore,
    updateKit,
    type ToasterState,
} from '../../../../stores/toasterStore';
import { useToasterPanel } from '../useToasterPanel';

const DEVICE_ID = 'toaster-panel-renders-1';

function writeRecord(changes: Partial<ToasterState>): void {
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, ...changes } });
}

function renderPanel() {
    const renders = { count: 0 };
    const hook = renderHook(() => {
        renders.count += 1;
        return useToasterPanel(DEVICE_ID);
    });
    return { renders, panel: hook.result };
}

describe('useToasterPanel re-renders', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    afterEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
    });

    it('stays still while only the playhead advances', () => {
        registerToasterDevice(DEVICE_ID);
        writeRecord({ isPlaying: true });
        const { renders } = renderPanel();
        const rendersBefore = renders.count;

        act(() => writeRecord({ currentStep: 1 }));
        act(() => writeRecord({ currentStep: 2 }));

        expect(renders.count).toBe(rendersBefore);
    });

    it('follows a kit edit', () => {
        registerToasterDevice(DEVICE_ID);
        const { panel } = renderPanel();

        act(() => updateKit(DEVICE_ID, { name: 'Rye' }));

        expect(panel.current.state.kit.name).toBe('Rye');
    });

    it('follows the selected pad', () => {
        registerToasterDevice(DEVICE_ID);
        const { panel } = renderPanel();

        act(() => selectPad(DEVICE_ID, 3));

        expect(panel.current.state.selectedPadIndex).toBe(3);
    });

    it('follows transport start', () => {
        registerToasterDevice(DEVICE_ID);
        const { panel } = renderPanel();

        act(() => writeRecord({ isPlaying: true, currentStep: 1 }));

        expect(panel.current.state.isPlaying).toBe(true);
    });

    it('follows the voice count that changes alongside a step', () => {
        registerToasterDevice(DEVICE_ID);
        const { panel } = renderPanel();

        act(() => writeRecord({ activeVoices: 5, currentStep: 1 }));

        expect(panel.current.state.activeVoices).toBe(5);
    });

    it('re-renders when the device registers', () => {
        const { renders, panel } = renderPanel();
        const rendersBefore = renders.count;

        act(() => registerToasterDevice(DEVICE_ID));

        expect(renders.count).toBeGreaterThan(rendersBefore);
        expect(panel.current.state.kit).toBe(toasterStore.value?.[DEVICE_ID]?.kit);
    });
});
