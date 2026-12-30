import { useState, type ReactElement } from 'react';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { clampDeviceParameterValue, createTrack, persistDevicePatch } from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { FermenterPanel } from '#/modules/Fermenter/presentations/views';
import { setFermenterDependencies } from '#/modules/Fermenter/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../FloatingDevicePanel';

const DEVICE_ID = 'fermenter-in-a-window';

function DeviceWindow({ onClose }: { onClose: () => void }): ReactElement {
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    return (
        <QueryClientProvider client={client}>
            <TooltipProvider>
                <FloatingDevicePanel
                    label="Fermenter"
                    labelColor="text-lit"
                    deviceColor="var(--color-device-fermenter)"
                    otherSurfaceOwnsEscape={() => false}
                    geometry={geometry}
                    setGeometry={setGeometry}
                    onClose={onClose}
                >
                    <FermenterPanel deviceId={DEVICE_ID} />
                </FloatingDevicePanel>
            </TooltipProvider>
        </QueryClientProvider>
    );
}

describe('a motion pad drag inside its device window', () => {
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter pad in a device window');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Synth', kind: 'midi', withoutDefaultDevice: true }),
                    devices: [
                        { id: DEVICE_ID, type: 'fermenter', name: 'Fermenter', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: 'track',
        });
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            resolveEligibleDeviceWriteTarget,
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('takes the first Escape for the drag and leaves the second to close the window', () => {
        // The pad's write leaves on the next frame for command handlers this case does not register; hold the frame.
        vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1);
        const onClose = vi.fn();
        render(<DeviceWindow onClose={onClose} />);
        const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });
        vi.spyOn(pad, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));
        const brightness = screen.getByRole('slider', { name: 'Brightness' });
        const resting = brightness.getAttribute('aria-valuenow');
        fireEvent.pointerDown(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        expect(brightness).toHaveAttribute('aria-valuenow', '0.9');

        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

        expect(onClose).not.toHaveBeenCalled();
        expect(brightness.getAttribute('aria-valuenow')).toBe(resting);
        fireEvent.pointerUp(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledOnce();
    });
});
