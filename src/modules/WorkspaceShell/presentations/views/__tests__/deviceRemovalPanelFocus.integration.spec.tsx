import { type ReactElement, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { InspectorPanel } from '#/modules/TimelineEditor/presentations/views';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../../components/FloatingDevicePanel';

// The removal is the store write the real command ends in. What is under test is where focus goes after it.
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    executeRemoveDeviceAction: async (deviceId: string) => {
        await Promise.resolve();
        showTrackWith(DEVICES.filter((device) => device.id !== deviceId));
        return { status: 'applied' };
    },
}));

const TRACK_ID = 'panel-track';

const DEVICES = [
    { id: 'device-comp', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
    { id: 'device-eq', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
];

function showTrackWith(devices: typeof DEVICES): void {
    const track = normalizeTrack({ id: TRACK_ID, name: 'Keys', kind: 'audio', devices });
    trackStore.set({ ...defaultTrackState, tracks: [track], selectedTrackId: TRACK_ID });
}

/** The floating editor of one device: like the app's, it closes in the commit that removes its device. */
function DeviceEditorWindow({ deviceId }: { deviceId: string }): ReactElement | null {
    const { tracks } = useStore(trackStore, defaultTrackState);
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    const listed = tracks.some((track) => track.devices.some((device) => device.id === deviceId));
    if (!listed) {
        return null;
    }
    return (
        <FloatingDevicePanel
            label="Compressor editor"
            labelColor="text-text-primary"
            geometry={geometry}
            setGeometry={setGeometry}
            otherSurfaceOwnsEscape={() => false}
            onClose={vi.fn()}
        >
            Editor
        </FloatingDevicePanel>
    );
}

/** The Inspector mounts before the device editor, as it does in the app shell. */
function Workspace({ editorOpen }: { editorOpen: boolean }): ReactElement {
    return (
        <TooltipProvider>
            <main id="main-content" tabIndex={-1}>
                Timeline
            </main>
            <button type="button">Browser key</button>
            <InspectorPanel />
            {editorOpen ? <DeviceEditorWindow deviceId="device-comp" /> : null}
        </TooltipProvider>
    );
}

async function removeCompressorByKeyboard(): Promise<void> {
    const remove = screen.getByRole('button', { name: 'Remove Compressor' });
    remove.focus();
    await act(async () => {
        fireEvent.click(remove);
        await Promise.resolve();
    });
}

describe('focus after a device is removed by keyboard while its floating editor is open', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        showTrackWith(DEVICES);
    });

    afterEach(() => {
        act(() => trackStore.set(defaultTrackState));
    });

    it('moves to the next device when the closing editor has lost its opener with the card', async () => {
        const { rerender } = render(<Workspace editorOpen={false} />);
        screen.getByRole('button', { name: 'Open Compressor' }).focus();
        rerender(<Workspace editorOpen />);
        expect(screen.getByRole('dialog', { name: 'Compressor editor' })).toHaveFocus();

        await removeCompressorByKeyboard();

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open EQ' })).toHaveFocus();
    });

    it('stays on an opener outside the rack that the closing editor hands it back to', async () => {
        const { rerender } = render(<Workspace editorOpen={false} />);
        const opener = screen.getByRole('button', { name: 'Browser key' });
        opener.focus();
        rerender(<Workspace editorOpen />);
        expect(screen.getByRole('dialog', { name: 'Compressor editor' })).toHaveFocus();

        await removeCompressorByKeyboard();

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
    });
});
