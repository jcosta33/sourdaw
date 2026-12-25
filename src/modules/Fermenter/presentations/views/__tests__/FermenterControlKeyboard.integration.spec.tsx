import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    getArrangementHandlers,
    persistDevicePatch,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { fromFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-keyboard';

describe('Fermenter real controls', () => {
    let originalScrollIntoView: PropertyDescriptor | undefined;

    beforeEach(async () => {
        originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: vi.fn(),
        });
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter control keyboard');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getFermenterHandlers());
        clearUndoHistory();
        projectStore.set({ ...defaultProjectStoreState, loading: false });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [
                        { id: DEVICE, type: 'fermenter', name: 'Fermenter', bypassed: false, parameterValues: {} },
                        { id: 'other', type: 'fermenter', name: 'Other', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        fermenterStore.set({});
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            resolveEligibleDeviceWriteTarget,
            updateDeviceParam: vi.fn(),
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        flushAutomergeStorageWrites();
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        if (originalScrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        }
        fermenterPatchBatcher.cancel(DEVICE);
        fermenterPatchBatcher.cancel('other');
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        fermenterStore.set({});
        fermenterDependenciesHolder.current = null;
    });
    function renderPanel() {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>
        );
    }
    it('routes oscillator Coarse and Fine keyboard steps to their own parameters', async () => {
        renderPanel();
        const publish = vi.spyOn(trackStore, 'set');
        const historyDepth = undoStore.value?.past.length ?? 0;
        for (const [label, key, before, after] of [
            ['Coarse', 'oscCoarse', 0, 1],
            ['Fine', 'oscFine', 0, 0.1],
        ] as const) {
            const control = screen.getByRole('slider', { name: label });
            const previousPatch = getFermenterState(DEVICE).patch;
            const previousValues = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
            expect(control).toHaveAttribute('aria-valuenow', String(before));
            control.focus();
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyUp(control, { key: 'ArrowUp' });
            await waitFor(() => {
                expect(Number(control.getAttribute('aria-valuenow'))).toBeCloseTo(after, 5);
                expect(getFermenterState(DEVICE).patch[key]).toBeCloseTo(after, 5);
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues[key]).toBeCloseTo(after, 5);
            });
            expect({ ...getFermenterState(DEVICE).patch, [key]: before }).toEqual(previousPatch);
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({
                ...previousValues,
                [key]: expect.closeTo(after, 5),
            });
            expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues).toEqual({});
            expect(publish).toHaveBeenCalledOnce();
            expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
            const document = getCrdtDoc<{
                tracks: { tracks: Array<{ devices: Array<{ parameterValues: Record<string, number> }> }> };
            }>('root');
            expect(document?.tracks.tracks[0]?.devices[0]?.parameterValues[key]).toBeCloseTo(after, 5);
            expect(document?.tracks.tracks[0]?.devices[1]?.parameterValues).toEqual({});
            publish.mockClear();
        }
    });
    it('switches Dist to Comp and back with the real controls', () => {
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Effects' }));
        const dist = screen.getByRole('button', { name: 'Distortion, Off' });
        const comp = screen.getByRole('button', { name: 'Compressor, Off' });
        expect(dist).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Distortion drive' })).toBeVisible();
        expect(screen.queryByRole('slider', { name: 'Compressor ratio' })).toBeNull();
        fireEvent.click(comp);
        expect(comp).toHaveAttribute('aria-pressed', 'true');
        expect(dist).not.toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByRole('slider', { name: 'Distortion drive' })).toBeNull();
        expect(screen.getByRole('slider', { name: 'Compressor ratio' })).toBeVisible();
        fireEvent.click(dist);
        expect(dist).toHaveAttribute('aria-pressed', 'true');
        expect(comp).not.toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Distortion drive' })).toBeVisible();
        expect(screen.queryByRole('slider', { name: 'Compressor ratio' })).toBeNull();
    });

    it.each([
        ['Level', '', '', [['Level', 'oscLevel', 0.8, 0.81]]],
        ['Noise', '', '', [['Noise level', 'noiseLevel', 0, 0.01]]],
        [
            'Unison',
            '',
            '',
            [
                ['Voices', 'unisonVoices', 1, 2],
                ['Detune', 'unisonDetune', 15, 16],
            ],
        ],
        [
            'amp Decay and Release',
            'Envelopes',
            '',
            [
                ['Amp decay', 'ampDecay', 0.2, 0.206],
                ['Amp release', 'ampRelease', 0.3, 0.306],
            ],
        ],
        [
            'amp Attack and Sustain',
            'Envelopes',
            '',
            [
                ['Amp attack', 'ampAttack', 0.01, 0.016],
                ['Amp sustain', 'ampSustain', 0.7, 0.71],
            ],
        ],
        [
            'Filter Cutoff and Env',
            'Filter',
            '',
            [
                ['Cutoff', 'filterCutoff', 5000, 5010],
                ['Envelope', 'filterEnvAmount', 0.5, 0.51],
            ],
        ],
        [
            'Filter Reso Drive and Key',
            'Filter',
            '',
            [
                ['Resonance', 'filterResonance', 1, 1.1],
                ['Drive', 'filterDrive', 0, 0.1],
                ['Key track', 'filterKeytrack', 0, 0.01],
            ],
        ],
        ['LFO Rate', 'Envelopes', '', [['LFO rate', 'lfoRate', 0, 0.1]]],
        [
            'LFO Pitch and Filter',
            'Envelopes',
            '',
            [
                ['LFO to pitch', 'lfoPitchAmount', 0, 0.01],
                ['LFO to filter', 'lfoFilterAmount', 0, 0.01],
            ],
        ],
        [
            'Comp',
            'Effects',
            'Compressor',
            [
                ['Compressor threshold', 'compThreshold', -20, -19],
                ['Compressor ratio', 'compRatio', 4, 4.5],
            ],
        ],
        [
            'Delay',
            'Effects',
            'Delay',
            [
                ['Delay time', 'delayTime', 375, 376],
                ['Delay feedback', 'delayFeedback', 0.35, 0.36],
            ],
        ],
        [
            'Dist',
            'Effects',
            '',
            [
                ['Distortion drive', 'distDrive', 0, 0.1],
                ['Distortion mix', 'distMix', 0, 0.01],
            ],
        ],
        [
            'Master',
            'Effects',
            'Output',
            [
                ['Output width', 'stereoWidth', 1, 1.01],
                ['Output master', 'masterGain', 1, 1.01],
            ],
        ],
        [
            'Reverb',
            'Effects',
            'Reverb',
            [
                ['Reverb mix', 'reverbMix', 0.2, 0.21],
                ['Reverb decay', 'reverbDecay', 0.5, 0.51],
            ],
        ],
        [
            'Chorus',
            'Effects',
            'Chorus',
            [
                ['Chorus rate', 'chorusRate', 1.2, 1.3],
                ['Chorus mix', 'chorusMix', 0, 0.01],
            ],
        ],
        [
            'Voice drive',
            'Effects',
            'Voice',
            [['Voice drive', 'voiceDrive', 0, 0.1]],
        ],
    ] as const)('routes %s keyboard steps to their matching parameters', async (_name, section, tab, controls) => {
        renderPanel();
        if (section) {
            fireEvent.click(screen.getAllByRole('tab', { name: section })[0]!);
        }
        if (tab) {
            fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${tab},`, 'u') }));
        }
        for (const [label, key, before, after] of controls) {
            const control = screen.getByRole('slider', { name: label });
            const previousPatch = getFermenterState(DEVICE).patch;
            const previousValues = trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
            expect(control).toHaveAttribute('aria-valuenow', String(before));
            control.focus();
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyUp(control, { key: 'ArrowUp' });
            await waitFor(() => {
                expect(control).toHaveAttribute('aria-valuenow', String(after));
                expect(getFermenterState(DEVICE).patch[key]).toBeCloseTo(after, 5);
                expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues[key]).toBeCloseTo(after, 5);
            });
            expect({ ...getFermenterState(DEVICE).patch, [key]: before }).toEqual(previousPatch);
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({
                ...previousValues,
                [key]: expect.closeTo(after, 5),
            });
            expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues).toEqual({});
        }
    });

    // MacroStrip maps labels by index from MACRO_LABELS in models/FermenterPatch.ts.
    it.each([
        ['Brightness', 0],
        ['Motion', 1],
        ['Width', 2],
        ['Dirt', 3],
        ['Space', 4],
        ['Punch', 5],
        ['Texture', 6],
        ['Character', 7],
    ] as const)('routes %s to macro index %i', async (label, index) => {
        renderPanel();
        const control = screen.getByRole('slider', { name: label });
        const previous = [...getFermenterState(DEVICE).patch.macros];
        expect(control).toHaveAttribute('aria-valuenow', '0.5');
        control.focus();
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(control).toHaveAttribute('aria-valuenow', '0.51');
            expect(getFermenterState(DEVICE).patch.macros[index]).toBeCloseTo(0.51, 5);
            const document = getCrdtDoc<{
                tracks: { tracks: Array<{ devices: Array<{ id: string; deviceState?: unknown }> }> };
            }>('root');
            const device = document?.tracks.tracks
                .flatMap((track) => track.devices)
                .find((candidate) => candidate.id === DEVICE);
            expect(fromFermenterDeviceState(device?.deviceState)?.macros[index]).toBeCloseTo(0.51, 5);
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.oscLevel ?? DEFAULT_PATCH.oscLevel).toBe(
                0.8
            );
        });
        const expected = [...previous];
        expected[index] = 0.51;
        expect(getFermenterState(DEVICE).patch.macros).toEqual(expected);
        expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues).toEqual({});
    });

    it('re-scrolls the focused macro unit when a keyboard edit marks the patch Modified', async () => {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        const scrolled: Array<{ element: HTMLElement; options: unknown }> = [];
        const scrollSpy = vi.fn(function (this: HTMLElement, options?: unknown) {
            scrolled.push({ element: this, options });
        });
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: scrollSpy,
        });

        try {
            renderPanel();
            expect(screen.queryByText('Modified')).not.toBeInTheDocument();

            const control = screen.getByRole('slider', { name: 'Brightness' });
            control.focus();
            scrollSpy.mockClear();
            scrolled.length = 0;

            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyUp(control, { key: 'ArrowUp' });

            await waitFor(() => {
                expect(screen.getByText('Modified')).toBeInTheDocument();
                expect(scrolled).toHaveLength(1);
            });

            const target = scrolled[0]!.element;
            expect(target).toHaveAttribute('data-macro-unit', 'Brightness');
            expect(target).toContainElement(control);
            expect(target).toHaveTextContent('Brightness');
            expect(target).toHaveTextContent('51%');
            expect(scrolled[0]!.options).toEqual({ block: 'nearest', inline: 'nearest' });
        } finally {
            if (descriptor) {
                Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor);
            } else {
                delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
            }
        }
    });
});
