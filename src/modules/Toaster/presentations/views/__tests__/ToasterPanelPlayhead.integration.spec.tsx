import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore, type Track } from '#/modules/Arrangement/stores';

import {
    registerToasterDevice,
    resetToasterDeviceLifecycleState,
    toasterStore,
    type ToasterState,
} from '../../../stores/toasterStore';
import { ToasterPanel } from '../ToasterPanel';

const DEVICE_ID = 'toaster-playhead-1';

function writeRecord(changes: Partial<ToasterState>): void {
    const instances = toasterStore.value ?? {};
    const record = instances[DEVICE_ID];
    if (!record) {
        throw new Error('The device must be registered');
    }
    toasterStore.set({ ...instances, [DEVICE_ID]: { ...record, ...changes } });
}

function track(id: string, parentId: string | null, devices: Track['devices']): Track {
    return {
        id,
        name: id,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices,
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationLanes: [],
    };
}

function stepTile(): HTMLElement {
    const tile = screen.getByText('Playback cursor').parentElement;
    if (!tile) {
        throw new Error('The Step tile must exist');
    }
    return tile;
}

describe('Toaster panel while a pattern plays', () => {
    beforeEach(() => {
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        cleanup();
        toasterStore.set({});
        resetToasterDeviceLifecycleState();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('moves the playhead in the grid, the ruler and the Step tile', () => {
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('button', { name: 'Pattern' }));
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));

        act(() => writeRecord({ currentStep: 3 }));

        expect(screen.getByTestId('toaster-step-0-3')).toHaveAttribute('data-current', 'true');
        expect(screen.getByTestId('toaster-step-0-0')).not.toHaveAttribute('data-current');
        expect(screen.getByTestId('toaster-ruler-step-3')).toHaveAttribute('aria-current', 'step');
        expect(screen.getByTestId('toaster-ruler-step-0')).not.toHaveAttribute('aria-current');
        expect(stepTile()).toHaveTextContent('Step4Playback cursor');
    });

    it("snaps back to the selected child track's pad while playing", () => {
        trackStore.set({
            tracks: [
                track('parent', null, [
                    { id: DEVICE_ID, name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                ]),
                track('pad-track-0', 'parent', []),
            ],
            selectedTrackId: 'pad-track-0',
            ghostClips: [],
        });
        registerToasterDevice(DEVICE_ID);
        render(<ToasterPanel deviceId={DEVICE_ID} />);
        act(() => writeRecord({ isPlaying: true, currentStep: 0 }));
        act(() => writeRecord({ currentStep: 1 }));

        fireEvent.click(screen.getByTestId('toaster-pad-2'));

        expect(toasterStore.value?.[DEVICE_ID]?.selectedPadIndex).toBe(0);
        expect(screen.getByTestId('toaster-pad-0')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByTestId('toaster-pad-2')).toHaveAttribute('aria-pressed', 'false');
    });
});
