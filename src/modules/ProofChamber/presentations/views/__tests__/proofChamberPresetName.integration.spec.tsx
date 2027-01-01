import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { chamberStore } from '../../../stores/chamberStore';
import { ProofChamberPanel } from '../ProofChamberPanel';

const SPACE_NAMES = ['Hall', 'Room', 'Plate', 'Chamber', 'Cathedral', 'Shimmer', 'Infinite', 'Spring'];
const ENTRIES_FROM_CUSTOM = [
    ['Next preset', 'Hall'],
    ['Previous preset', 'Spring'],
] as const;

/** The name in the preset slot, the one titled element of its group. */
function shownName(): HTMLElement {
    return within(screen.getByRole('group', { name: 'Preset' })).getByTitle(/./);
}

function historyDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

/** Runs a gesture that writes, and waits for the write to reach the project's history. */
async function written(gesture: () => void): Promise<void> {
    const depth = historyDepth();
    gesture();
    await waitFor(() => expect(historyDepth()).toBeGreaterThan(depth));
}

async function chooseSpace(name: string): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
    const list = screen.getByRole('dialog', { name: 'Dutch Oven presets' });
    await written(() => fireEvent.click(within(list).getByRole('button', { name })));
}

async function stepPreset(name: 'Previous preset' | 'Next preset'): Promise<void> {
    await written(() => fireEvent.click(screen.getByRole('button', { name })));
}

async function shrinkSize(): Promise<void> {
    await written(() => {
        const size = screen.getByRole('slider', { name: 'Size' });
        fireEvent.keyDown(size, { key: 'ArrowDown' });
        fireEvent.keyUp(size, { key: 'ArrowDown' });
    });
}

describe('the name in the Dutch Oven preset slot', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Dutch Oven preset name');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        chamberStore.set({ activeInstanceId: null, instances: {} });
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'track',
                        name: 'Reverb',
                        kind: 'audio',
                        devices: [
                            { id: 'a', name: 'Dutch Oven', type: 'dutch-oven', bypassed: false, parameterValues: {} },
                        ],
                    },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        chamberStore.set({ activeInstanceId: null, instances: {} });
    });

    it('reads Custom on a device that nothing has been loaded into', () => {
        render(<ProofChamberPanel deviceId="a" />);

        expect(shownName()).toHaveTextContent(/^Custom$/);
    });

    it.each(SPACE_NAMES)('reads %s once chosen, and again after the settings are read back', async (name) => {
        const panel = render(<ProofChamberPanel deviceId="a" />);

        await chooseSpace(name);
        expect(shownName()).toHaveTextContent(new RegExp(`^${name}$`));

        panel.unmount();
        act(() => chamberStore.set({ activeInstanceId: null, instances: {} }));
        render(<ProofChamberPanel deviceId="a" />);

        expect(shownName()).toHaveTextContent(new RegExp(`^${name}$`));
        expect(chamberStore.value?.instances.a?.engineState.space).toBe('hall');
    });

    it('reads Custom once a knob moves a loaded value', async () => {
        render(<ProofChamberPanel deviceId="a" />);
        await chooseSpace('Cathedral');

        await shrinkSize();

        expect(shownName()).toHaveTextContent(/^Custom$/);
    });

    it('reads Custom once the algorithm changes', async () => {
        render(<ProofChamberPanel deviceId="a" />);
        await chooseSpace('Cathedral');

        const algorithms = screen.getByRole('group', { name: 'Reverb algorithm' });
        await written(() => fireEvent.click(within(algorithms).getByRole('button', { name: 'FDN 8' })));

        expect(shownName()).toHaveTextContent(/^Custom$/);
    });

    it('steps forward and back through the spaces, wrapping at both ends', async () => {
        render(<ProofChamberPanel deviceId="a" />);
        await chooseSpace('Spring');

        await stepPreset('Next preset');
        expect(shownName()).toHaveTextContent(/^Hall$/);

        await stepPreset('Previous preset');
        expect(shownName()).toHaveTextContent(/^Spring$/);

        await stepPreset('Previous preset');
        expect(shownName()).toHaveTextContent(/^Infinite$/);
    });

    it.each(ENTRIES_FROM_CUSTOM)('from Custom on a device never loaded, %s gives %s', async (key, name) => {
        render(<ProofChamberPanel deviceId="a" />);
        expect(shownName()).toHaveTextContent(/^Custom$/);

        await stepPreset(key);

        expect(shownName()).toHaveTextContent(new RegExp(`^${name}$`));
    });

    it.each(ENTRIES_FROM_CUSTOM)('from Custom after an edit to a loaded space, %s gives %s', async (key, name) => {
        render(<ProofChamberPanel deviceId="a" />);
        await chooseSpace('Cathedral');
        await shrinkSize();
        expect(shownName()).toHaveTextContent(/^Custom$/);

        await stepPreset(key);

        expect(shownName()).toHaveTextContent(new RegExp(`^${name}$`));
    });
});
