import { getHeads } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, restoreTrackSnapshot } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { chamberStore } from '../../../stores/chamberStore';
import { ProofChamberPanel } from '../ProofChamberPanel';

vi.mock('../useDutchOvenDecay', () => ({
    useDutchOvenDecay: vi.fn(() => ({ kind: 'waiting' })),
}));

function deviceState(id: string) {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === id)?.deviceState;
}

const EDITOR_GROUPS = [
    ['Tail view', ['Decay EQ LF', 'Decay EQ LM', 'Decay EQ Mid', 'Decay EQ UM', 'Decay EQ HF', 'Decay EQ Air']],
    ['First reflections', ['Pre-delay', 'Size', 'Early/Late']],
    ['Tail', ['Decay', 'Damping', 'Diffusion', 'Density', 'Gravity']],
    ['Character', ['Amount', 'Mod rate', 'Mod depth']],
    ['Output', ['Mix', 'Width', 'Low cut', 'High cut']],
] as const;

function expectCompleteEditor(panel: HTMLElement): void {
    for (const [region, names] of EDITOR_GROUPS) {
        const group = within(within(panel).getByRole('region', { name: region }));
        expect(group.getAllByRole('slider')).toHaveLength(names.length);
        for (const name of names) {
            expect(group.getByRole('slider', { name })).toBeVisible();
        }
    }
}

describe('Dutch Oven complete editor and legacy disclosure metadata', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Dutch Oven disclosure view');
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
                            {
                                id: 'a',
                                name: 'Dutch Oven A',
                                type: 'dutch-oven',
                                bypassed: false,
                                parameterValues: { width: 1.37, gravity: 0.23, shimmer: 1, saturation: 1 },
                            },
                            { id: 'b', name: 'Dutch Oven B', type: 'dutch-oven', bypassed: false, parameterValues: {} },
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

    it('navigates the full deck without changing the project, history, or a second editor', () => {
        const panel = render(<ProofChamberPanel deviceId="a" />);
        const otherPanel = render(<ProofChamberPanel deviceId="b" />);
        const controls = within(panel.container);
        expectCompleteEditor(panel.container);
        const sliders = controls.getAllByRole('slider');
        const before = structuredClone(trackStore.value);
        const history = undoStore.value;
        const heads = getHeads(getCrdtDoc('root')!);
        const otherState = chamberStore.value?.instances.b;

        const views = within(controls.getByRole('tablist', { name: 'Dutch Oven sections' }));
        for (const name of ['Signal flow', 'Reverb']) {
            fireEvent.click(views.getByRole('tab', { name }));
        }

        const currentSliders = controls.getAllByRole('slider');
        expect(currentSliders).toHaveLength(sliders.length);
        for (const [index, slider] of currentSliders.entries()) {
            expect(slider).toBe(sliders[index]);
        }
        expect(controls.getByRole('slider', { name: 'Gravity' })).toHaveAttribute('aria-valuenow', '0.23');
        const otherViews = within(otherPanel.container).getByRole('tablist', { name: 'Dutch Oven sections' });
        expect(within(otherViews).getByRole('tab', { name: 'Reverb' })).toHaveAttribute('aria-selected', 'true');
        expect(chamberStore.value?.instances.b).toEqual(otherState);
        flushAutomergeStorageWrites();
        expect(getHeads(getCrdtDoc('root')!)).toEqual(heads);
        expect(trackStore.value).toEqual(before);
        expect(undoStore.value).toEqual(history);
    });

    it('hydrates distinct historic levels after session-store loss without changing the complete editor', async () => {
        const parameters = structuredClone(
            trackStore.value?.tracks[0]?.devices.map((device) => device.parameterValues)
        );
        await act(async () => {
            await executeAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'a', state: { version: 1, data: { disclosureTier: 'lab' } } },
            });
            await executeAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'b', state: { version: 1, data: { uiLevel: 2 } } },
            });
        });
        expect(deviceState('a')).toEqual({ version: 1, data: { disclosureTier: 'lab' } });
        expect(deviceState('b')).toEqual({ version: 1, data: { uiLevel: 2 } });
        const mounted = render(<ProofChamberPanel deviceId="a" />);
        expect(chamberStore.value?.instances.a?.uiLevel).toBe(5);
        mounted.unmount();
        act(() => chamberStore.set({ activeInstanceId: null, instances: {} }));
        const restored = render(<ProofChamberPanel deviceId="a" />);
        expect(chamberStore.value?.instances.a?.uiLevel).toBe(5);
        expect(screen.getByRole('slider', { name: 'Width' })).toHaveAttribute('aria-valuenow', '1.37');
        expectCompleteEditor(restored.container);
        restored.unmount();
        const second = render(<ProofChamberPanel deviceId="b" />);
        expect(chamberStore.value?.instances.b?.uiLevel).toBe(2);
        expect(screen.getByRole('slider', { name: 'Width' })).toBeVisible();
        expectCompleteEditor(second.container);
        expect(trackStore.value?.tracks[0]?.devices.map((device) => device.parameterValues)).toEqual(parameters);
    });

    it('offers all six decay EQ bands on FDN 8 without stored Freeze', async () => {
        const panel = render(<ProofChamberPanel deviceId="a" />);
        const algorithms = within(panel.container).getByRole('group', { name: 'Reverb algorithm' });
        fireEvent.click(within(algorithms).getByRole('button', { name: 'FDN 8' }));
        await waitFor(() => expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.algorithm).toBe(1));

        for (const name of ['LF', 'LM', 'Mid', 'UM', 'HF', 'Air']) {
            const band = within(panel.container).getByRole('slider', { name: `Decay EQ ${name}` });
            expect(band).toBeVisible();
            expect(band).not.toHaveAttribute('aria-disabled');
        }
    });

    it('undoes a whole Decay EQ point drag in one step', async () => {
        const panel = render(<ProofChamberPanel deviceId="a" />);
        const point = within(panel.container).getByRole('slider', { name: 'Decay EQ Mid' }).closest('div');
        if (!point) {
            throw new TypeError('The Decay EQ point is missing');
        }
        Object.defineProperty(point, 'setPointerCapture', { value: vi.fn() });
        const stored = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues.decay_eq_2 ?? 1;

        fireEvent.pointerDown(point, { pointerId: 1, button: 0, clientY: 100 });
        fireEvent.pointerMove(point, { pointerId: 1, clientY: 45 });
        fireEvent.pointerMove(point, { pointerId: 1, clientY: 155 });
        fireEvent.pointerUp(point, { pointerId: 1 });
        await waitFor(() => expect(stored()).toBe(0.5));
        await act(async () => {
            await undo();
        });

        expect(stored()).toBe(1);
    });

    it('edits and reopens all six FDN decay EQ bands after storing Plate Freeze', async () => {
        const panel = render(<ProofChamberPanel deviceId="a" />);
        const freeze = within(panel.container).getByRole('button', { name: 'Freeze' });
        fireEvent.click(freeze);
        await waitFor(() => expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.freeze).toBe(1));
        const names = ['LF', 'LM', 'Mid', 'UM', 'HF', 'Air'];
        expect(within(panel.container).queryByRole('slider', { name: /^Decay EQ / })).not.toBeInTheDocument();
        expect(within(panel.container).getByRole('button', { name: 'Decay EQ' })).toHaveAccessibleDescription(
            /Freeze is engaged/i
        );

        const algorithms = within(panel.container).getByRole('group', { name: 'Reverb algorithm' });
        fireEvent.click(within(algorithms).getByRole('button', { name: 'FDN 8' }));
        await waitFor(() => expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.algorithm).toBe(1));
        expect(freeze).toHaveAttribute('aria-disabled', 'true');
        expect(freeze).toHaveAttribute('aria-pressed', 'false');

        const values = [0.75, 1.25, 1.5, 1.75, 2, 2.25];
        for (const [index, name] of names.entries()) {
            const band = within(panel.container).getByRole('slider', { name: `Decay EQ ${name}` });
            expect(band).toBeVisible();
            expect(band).not.toHaveAttribute('aria-disabled');
            band.focus();
            expect(band).toHaveFocus();
            const value = values[index]!;
            // JSDOM does not apply the browser's default range-key movement.
            fireEvent.keyDown(band, { key: 'ArrowRight' });
            fireEvent.change(band, { target: { value: String(value) } });
            await waitFor(() =>
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues[`decay_eq_${index}`]).toBe(value)
            );
        }

        const saved = structuredClone({ tracks: trackStore.value?.tracks, selectedTrackId: null });
        panel.unmount();
        act(() => {
            chamberStore.set({ activeInstanceId: null, instances: {} });
            trackStore.set({ ...defaultTrackState, tracks: [] });
            restoreTrackSnapshot(saved);
        });

        const reopened = render(<ProofChamberPanel deviceId="a" />);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.freeze).toBe(1);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.algorithm).toBe(1);
        for (const [index, name] of names.entries()) {
            const band = within(reopened.container).getByRole('slider', { name: `Decay EQ ${name}` });
            expect(band).not.toHaveAttribute('aria-disabled');
            expect(band).toHaveValue(String(values[index]));
        }
    });

    it('shows lamp keys off under Spring, keeps their stored values, and shows them on again on Plate', async () => {
        const panel = render(<ProofChamberPanel deviceId="a" />);
        const controls = within(panel.container);
        const algorithms = within(controls.getByRole('group', { name: 'Reverb algorithm' }));
        const stored = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
        fireEvent.click(controls.getByRole('button', { name: 'Freeze' }));
        await waitFor(() => expect(stored()?.freeze).toBe(1));
        const keys = ['Freeze', 'Shimmer', 'Saturation'].map((name) => controls.getByRole('button', { name }));
        for (const key of keys) {
            expect(key).toHaveAttribute('aria-pressed', 'true');
        }

        fireEvent.click(algorithms.getByRole('button', { name: 'Spring' }));
        await waitFor(() => expect(stored()?.algorithm).toBe(3));
        for (const key of keys) {
            expect(key).toHaveAttribute('aria-pressed', 'false');
            expect(key).toHaveAttribute('aria-disabled', 'true');
            fireEvent.click(key);
        }

        fireEvent.click(algorithms.getByRole('button', { name: 'Plate' }));
        await waitFor(() => expect(stored()?.algorithm).toBe(0));
        expect(stored()).toMatchObject({ freeze: 1, shimmer: 1, saturation: 1 });
        for (const key of keys) {
            expect(key).toHaveAttribute('aria-pressed', 'true');
            expect(key).not.toHaveAttribute('aria-disabled');
        }
    });

    it('keeps saved Reverse decay EQ bands in the project and says why they cannot be edited', async () => {
        await act(async () => {
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'decay_eq_2', value: 1.75 },
            });
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'algorithm', value: 6 },
            });
        });
        render(<ProofChamberPanel deviceId="a" />);

        const tail = within(screen.getByRole('region', { name: 'Tail view' }));
        expect(tail.queryByRole('slider')).not.toBeInTheDocument();
        const stand = tail.getByRole('button', { name: 'Decay EQ' });
        expect(stand).toHaveAccessibleDescription(/Reverse.*no feedback/i);

        const heads = getHeads(getCrdtDoc('root')!);
        fireEvent.click(stand);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.decay_eq_2).toBe(1.75);
        expect(getHeads(getCrdtDoc('root')!)).toEqual(heads);
    });
});
