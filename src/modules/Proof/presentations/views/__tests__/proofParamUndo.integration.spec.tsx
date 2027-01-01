import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    sanitizeTrackSnapshot,
    trackStore,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { configureAudioDeviceRuntimeSink, updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeUserAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { DEFAULT_PATCH } from '../../../models/ProofPatch';
import { getProofState, proofStore, updateProofPatch } from '../../../stores/proofStore';
import { proofParamCommit } from '../../../useCases/proofParamBridge/proofParamCommit';
import { proofPatchProjection } from '../../../useCases/proofParamBridge/reconcileProofPatch';
import { registerProofDevice } from '../../../useCases/proofParamBridge/registerProofDevice';
import { reorderChain } from '../../../useCases/proofParamBridge/reorderChain';
import { setProofParamWithPatch } from '../../../useCases/proofParamBridge/setProofParamWithPatch';
import { unregisterProofDevice } from '../../../useCases/proofParamBridge/unregisterProofDevice';
import { resetProofForProject } from '../../../useCases/resetProofForProject';
import { selectProofPatch } from '../../../useCases/selectProofPatch';
import { eqFreqToX, eqGainToY } from '../../helpers/proofEqResponseMath';
import { ProofPanel } from '../ProofPanel';

type CaptureAuthorityOverride = (
    trackId: string,
    deviceId: string,
    paramId: string,
    owner?: symbol
) => {
    owner: symbol;
    isCurrent: () => boolean;
    canCommit: () => boolean;
    release: () => void;
};

const audioEngine = vi.hoisted(
    (): {
        updateDeviceParam: ReturnType<typeof vi.fn>;
        updateDevicePatch: ReturnType<typeof vi.fn>;
        captureAuthority: CaptureAuthorityOverride | null;
    } => ({
        updateDeviceParam: vi.fn(),
        updateDevicePatch: vi.fn(),
        captureAuthority: null,
    })
);

const PROJECT_ID = 'proof-param-undo-integration';
const TRACK_ID = 'track';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted' as const, application: 'applied' as const })),
        initializeTrackStripFromSnapshot: vi.fn(() => ({
            acceptance: 'accepted' as const,
            application: 'applied' as const,
        })),
        captureDeviceParameterRuntimeWriteAuthority: (
            trackId: string,
            deviceId: string,
            paramId: string,
            owner?: symbol
        ) => {
            if (audioEngine.captureAuthority) {
                return audioEngine.captureAuthority(trackId, deviceId, paramId, owner);
            }
            return actual.captureDeviceParameterRuntimeWriteAuthority(trackId, deviceId, paramId, owner);
        },
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped' as const, reason: 'test' })),
        updateDeviceParam: audioEngine.updateDeviceParam,
        updateDevicePatch: audioEngine.updateDevicePatch,
    };
});

function registerHandlers(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function projectDevice(deviceId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
}

function rawDevice(deviceId: string) {
    return getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')
        ?.tracks.tracks.flatMap((track) => track.devices)
        .find((device) => device.id === deviceId);
}

function projectParameter(deviceId: string, paramId: string): number | undefined {
    return projectDevice(deviceId)?.parameterValues[paramId];
}

function rawParameter(deviceId: string, paramId: string): number | undefined {
    return rawDevice(deviceId)?.parameterValues[paramId];
}

function enginePlays(deviceId: string, paramId: string): number | undefined {
    return audioEngine.updateDeviceParam.mock.calls.findLast(
        ([, writtenDeviceId, writtenParam]) => writtenDeviceId === deviceId && writtenParam === paramId
    )?.[3];
}

function historyLength(): number {
    let steps = 0;
    let activeGroupId: string | undefined;
    for (const entry of captureUndoHistory().past) {
        if (entry.groupId !== undefined && entry.groupId === activeGroupId) {
            continue;
        }
        activeGroupId = entry.groupId;
        steps += 1;
    }
    return steps;
}

async function addProofDevice(deviceId: string): Promise<void> {
    await act(async () => {
        await executeUserAppAction({
            type: 'addDevice',
            payload: { trackId: TRACK_ID, deviceType: 'proof', deviceId },
        });
    });
}

function selectSection(name: string): void {
    const tablist = screen.getByRole('tablist', { name: 'Proof editor sections' });
    fireEvent.click(within(tablist).getByRole('tab', { name }));
}

function beginPointerDrag(element: HTMLElement, clientY = 100, pointerId = 1): void {
    Object.defineProperties(element, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
    fireEvent.pointerDown(element, { button: 0, pointerId, clientY });
}

function installRuntimeAuthorityTracker(): () => void {
    const writeOwners = new Map<string, symbol | undefined>();
    const writeSequences = new Map<string, number>();
    let nextSequence = 1;
    const originalUpdate = audioEngine.updateDeviceParam.getMockImplementation();
    audioEngine.updateDeviceParam.mockImplementation(
        (trackId: string, deviceId: string, paramId: string, _value: number, owner?: symbol) => {
            const key = JSON.stringify([trackId, deviceId, paramId]);
            writeOwners.set(key, owner);
            writeSequences.set(key, nextSequence++);
        }
    );
    audioEngine.captureAuthority = (
        trackId: string,
        deviceId: string,
        paramId: string,
        owner: symbol = Symbol('test-runtime-write')
    ) => {
        const key = JSON.stringify([trackId, deviceId, paramId]);
        const capturedSequence = writeSequences.get(key);
        return {
            owner,
            isCurrent: () => writeOwners.get(key) === owner,
            canCommit: () => writeOwners.get(key) === owner || writeSequences.get(key) === capturedSequence,
            release: () => {
                if (writeOwners.get(key) === owner) {
                    writeOwners.delete(key);
                }
            },
        };
    };
    return () => {
        audioEngine.captureAuthority = null;
        if (originalUpdate) {
            audioEngine.updateDeviceParam.mockImplementation(originalUpdate);
        } else {
            audioEngine.updateDeviceParam.mockReset();
        }
    };
}

describe('Proof parameter undoable edits through real Command and CRDT', () => {
    let notices: NotifyPayload[] = [];

    beforeEach(async () => {
        notices = [];
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        bus.on('ui.notify', (notice) => {
            notices.push(notice);
        });
        setNotificationEventBus(bus);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT_ID);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearUndoHistory();
        registerHandlers();
        audioEngine.updateDeviceParam.mockClear();
        audioEngine.updateDevicePatch.mockClear();
        proofStore.set({});
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [{ id: TRACK_ID, name: 'Mastering', kind: 'audio', devices: [] }],
            }).tracks,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        unregisterProofDevice('a');
        unregisterProofDevice('b');
        resetProofForProject();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        clearUndoHistory();
        configureAutomergeStoragePort(null);
    });

    it.each([
        {
            name: 'inputGain',
            section: 'Chain',
            sliderName: 'Input gain',
            key: 'ArrowUp',
            paramId: 'input_gain',
            initial: 0,
            edited: 0.5,
            patchKey: 'inputGain' as const,
            initiallySaved: true,
        },
        {
            name: 'outputGain',
            section: 'Chain',
            sliderName: 'Output gain',
            key: 'ArrowUp',
            paramId: 'output_gain',
            initial: 0,
            edited: 0.5,
            patchKey: 'outputGain' as const,
            initiallySaved: true,
        },
        {
            name: 'limRelease',
            section: 'Limiter',
            sliderName: 'Limiter release',
            key: 'ArrowUp',
            paramId: 'lim_release',
            initial: 100,
            edited: 101,
            patchKey: 'limRelease' as const,
            initiallySaved: false,
        },
        {
            name: 'imgMonoBassFreq',
            section: 'Imager',
            sliderName: 'Imager auto mono bass frequency',
            key: 'ArrowUp',
            paramId: 'img_mono_bass_freq',
            initial: 80,
            edited: 81,
            patchKey: 'imgMonoBassFreq' as const,
            initiallySaved: false,
        },
    ])(
        'adds Proof via addDevice, undoes and redoes scalar $name while keeping Proof on the track',
        async ({ section, sliderName, key, paramId, initial, edited, patchKey, initiallySaved }) => {
            await addProofDevice('a');
            render(<ProofPanel deviceId="a" />);
            selectSection(section);
            const slider = screen.getByRole('slider', { name: sliderName });
            const baseHistory = historyLength();

            fireEvent.keyDown(slider, { key });
            fireEvent.keyUp(slider, { key });

            await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
            expect(projectParameter('a', paramId)).toBe(edited);
            expect(rawParameter('a', paramId)).toBe(edited);
            expect(getProofState('a').patch[patchKey]).toBe(edited);
            expect(slider).toHaveAttribute('aria-valuenow', String(edited));
            expect(enginePlays('a', paramId)).toBe(edited);

            audioEngine.updateDeviceParam.mockClear();
            await act(() => undo());
            expect(projectDevice('a')).toBeDefined();
            expect(rawDevice('a')).toBeDefined();
            const expectedRestored = initiallySaved ? initial : undefined;
            expect(projectParameter('a', paramId)).toBe(expectedRestored);
            expect(rawParameter('a', paramId)).toBe(expectedRestored);
            expect(getProofState('a').patch[patchKey]).toBe(initial);
            expect(slider).toHaveAttribute('aria-valuenow', String(initial));
            expect(enginePlays('a', paramId)).toBe(initial);

            await act(() => redo());
            expect(projectParameter('a', paramId)).toBe(edited);
            expect(rawParameter('a', paramId)).toBe(edited);
            expect(getProofState('a').patch[patchKey]).toBe(edited);
            expect(slider).toHaveAttribute('aria-valuenow', String(edited));
            expect(enginePlays('a', paramId)).toBe(edited);
        }
    );

    it.each([
        {
            section: 'EQ',
            buttonName: 'EQ module',
            paramId: 'eq_bypass',
            patchKey: 'eqBypassed' as const,
            initialBypassed: false,
        },
        {
            section: 'Dynamics',
            buttonName: 'Dynamics module',
            paramId: 'dyn_bypass',
            patchKey: 'dynBypassed' as const,
            initialBypassed: false,
        },
        {
            section: 'Imager',
            buttonName: 'Imager module',
            paramId: 'img_bypass',
            patchKey: 'imgBypassed' as const,
            initialBypassed: false,
        },
        {
            section: 'Exciter',
            buttonName: 'Exciter module',
            paramId: 'exc_bypass',
            patchKey: 'excBypassed' as const,
            initialBypassed: true,
        },
        {
            section: 'Limiter',
            buttonName: 'Limiter module',
            paramId: 'lim_bypass',
            patchKey: 'limBypassed' as const,
            initialBypassed: false,
        },
    ])(
        'undoes and redoes $buttonName toggle (initial bypassed=$initialBypassed)',
        async ({ section, buttonName, paramId, patchKey, initialBypassed }) => {
            await addProofDevice('a');
            render(<ProofPanel deviceId="a" />);
            selectSection(section);
            let toggle: HTMLElement;
            if (section === 'EQ' || section === 'Dynamics' || section === 'Imager' || section === 'Exciter') {
                toggle = screen.getByRole('button', { name: buttonName });
            } else {
                const controls = screen.getByRole('region', { name: `${section} controls` });
                toggle = within(controls).getByRole('button', { name: buttonName });
            }
            const baseHistory = historyLength();
            const toggledBypassed = !initialBypassed;
            const initialEncoded = initialBypassed ? 1 : 0;
            const toggledEncoded = toggledBypassed ? 1 : 0;

            fireEvent.click(toggle);
            await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
            expect(projectParameter('a', paramId)).toBe(toggledEncoded);
            expect(rawParameter('a', paramId)).toBe(toggledEncoded);
            expect(getProofState('a').patch[patchKey]).toBe(toggledBypassed);
            expect(toggle).toHaveAttribute('aria-pressed', String(!toggledBypassed));
            expect(enginePlays('a', paramId)).toBe(toggledEncoded);

            await act(() => undo());
            expect(projectDevice('a')).toBeDefined();
            expect(projectParameter('a', paramId)).toBeUndefined();
            expect(rawParameter('a', paramId)).toBeUndefined();
            expect(getProofState('a').patch[patchKey]).toBe(initialBypassed);
            expect(toggle).toHaveAttribute('aria-pressed', String(!initialBypassed));
            expect(enginePlays('a', paramId)).toBe(initialEncoded);

            await act(() => redo());
            expect(projectParameter('a', paramId)).toBe(toggledEncoded);
            expect(rawParameter('a', paramId)).toBe(toggledEncoded);
            expect(getProofState('a').patch[patchKey]).toBe(toggledBypassed);
            expect(toggle).toHaveAttribute('aria-pressed', String(!toggledBypassed));
            expect(enginePlays('a', paramId)).toBe(toggledEncoded);
        }
    );

    it('undoes and redoes Imager auto mono bass toggle (starts true)', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Imager');
        const toggle = screen.getByRole('button', { name: 'Imager auto mono bass' });
        const baseHistory = historyLength();

        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(toggle);
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(projectParameter('a', 'img_auto_mono_bass')).toBe(0);
        expect(rawParameter('a', 'img_auto_mono_bass')).toBe(0);
        expect(getProofState('a').patch.imgAutoMonoBass).toBe(false);
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(enginePlays('a', 'img_auto_mono_bass')).toBe(0);

        await act(() => undo());
        expect(projectParameter('a', 'img_auto_mono_bass')).toBeUndefined();
        expect(rawParameter('a', 'img_auto_mono_bass')).toBeUndefined();
        expect(getProofState('a').patch.imgAutoMonoBass).toBe(true);
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        expect(enginePlays('a', 'img_auto_mono_bass')).toBe(1);

        await act(() => redo());
        expect(projectParameter('a', 'img_auto_mono_bass')).toBe(0);
        expect(rawParameter('a', 'img_auto_mono_bass')).toBe(0);
        expect(getProofState('a').patch.imgAutoMonoBass).toBe(false);
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(enginePlays('a', 'img_auto_mono_bass')).toBe(0);
    });

    it('undoes and redoes discrete dither mode and bit depth choices', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const limiter = within(screen.getByRole('region', { name: 'Limiter controls' }));
        const ditherGroup = limiter.getByRole('radiogroup', { name: 'Dither' });
        const bitsGroup = limiter.getByRole('radiogroup', { name: 'Bits' });
        const baseHistory = historyLength();

        fireEvent.click(within(ditherGroup).getByRole('radio', { name: 'Noise shaped' }));
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(projectParameter('a', 'dither_mode')).toBe(2);
        expect(rawParameter('a', 'dither_mode')).toBe(2);
        expect(getProofState('a').patch.ditherMode).toBe('noise_shaped');
        expect(within(ditherGroup).getByRole('radio', { name: 'Noise shaped' })).toHaveAttribute(
            'aria-checked',
            'true'
        );
        expect(enginePlays('a', 'dither_mode')).toBe(2);

        fireEvent.click(within(bitsGroup).getByRole('radio', { name: '24' }));
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(projectParameter('a', 'dither_bits')).toBe(24);
        expect(rawParameter('a', 'dither_bits')).toBe(24);
        expect(getProofState('a').patch.ditherBits).toBe(24);
        expect(within(bitsGroup).getByRole('radio', { name: '24' })).toHaveAttribute('aria-checked', 'true');
        expect(enginePlays('a', 'dither_bits')).toBe(24);

        await act(() => undo());
        expect(projectParameter('a', 'dither_bits')).toBeUndefined();
        expect(rawParameter('a', 'dither_bits')).toBeUndefined();
        expect(getProofState('a').patch.ditherBits).toBe(16);
        expect(within(bitsGroup).getByRole('radio', { name: '16' })).toHaveAttribute('aria-checked', 'true');
        expect(enginePlays('a', 'dither_bits')).toBe(16);

        await act(() => undo());
        expect(projectParameter('a', 'dither_mode')).toBeUndefined();
        expect(rawParameter('a', 'dither_mode')).toBeUndefined();
        expect(getProofState('a').patch.ditherMode).toBe('off');
        expect(within(ditherGroup).getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true');
        expect(enginePlays('a', 'dither_mode')).toBe(0);

        await act(() => redo());
        expect(projectParameter('a', 'dither_mode')).toBe(2);
        expect(getProofState('a').patch.ditherMode).toBe('noise_shaped');
        await act(() => redo());
        expect(projectParameter('a', 'dither_bits')).toBe(24);
        expect(getProofState('a').patch.ditherBits).toBe(24);
    });

    it('undoes and redoes EQ band controls and curve drag in one step', async () => {
        await addProofDevice('a');
        const { container } = render(<ProofPanel deviceId="a" />);
        selectSection('EQ');
        const band0Enable = screen.getByRole('button', { name: 'EQ Low cut band' });
        const band2Q = screen.getByRole('slider', { name: 'EQ Low-Mid Q' });
        const baseHistory = historyLength();

        fireEvent.click(band0Enable);
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(projectParameter('a', 'eq_band0_enabled')).toBe(1);
        expect(getProofState('a').patch.eqBands[0]?.enabled).toBe(true);
        expect(band0Enable).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(
            within(screen.getByRole('radiogroup', { name: 'Type' })).getByRole('radio', { name: 'Low shelf' })
        );
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(projectParameter('a', 'eq_band2_type')).toBe(1);
        expect(getProofState('a').patch.eqBands[2]?.type).toBe(1);

        fireEvent.click(
            within(screen.getByRole('radiogroup', { name: 'Channel' })).getByRole('radio', { name: 'Side' })
        );
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 3));
        expect(projectParameter('a', 'eq_band2_channel')).toBe(2);
        expect(getProofState('a').patch.eqBands[2]?.channel).toBe(2);

        fireEvent.keyDown(band2Q, { key: 'ArrowUp' });
        fireEvent.keyUp(band2Q, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 4));
        expect(projectParameter('a', 'eq_band2_q')).toBeCloseTo(1.1, 10);
        expect(getProofState('a').patch.eqBands[2]?.q).toBeCloseTo(1.1, 10);

        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected EQ curve canvas');
        }
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);
        Object.defineProperties(canvas, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });
        fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 11 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 18, clientY: peakY - 50, pointerId: 11 });
        expect(historyLength()).toBe(baseHistory + 4);
        fireEvent.pointerUp(canvas, { pointerId: 11 });

        await waitFor(() => expect(historyLength()).toBe(baseHistory + 5));
        const draggedFreq = getProofState('a').patch.eqBands[2]!.freq;
        const draggedGain = getProofState('a').patch.eqBands[2]!.gain;
        expect(draggedFreq).not.toBe(250);
        expect(draggedGain).not.toBe(0);
        expect(rawParameter('a', 'eq_band2_freq')).toBe(draggedFreq);
        expect(rawParameter('a', 'eq_band2_gain')).toBe(draggedGain);

        await act(() => undo());
        expect(rawParameter('a', 'eq_band2_freq')).toBeUndefined();
        expect(rawParameter('a', 'eq_band2_gain')).toBeUndefined();
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: 250, gain: 0 });
        expect(enginePlays('a', 'eq_band2_freq')).toBe(250);
        expect(enginePlays('a', 'eq_band2_gain')).toBe(0);

        await act(() => redo());
        expect(rawParameter('a', 'eq_band2_freq')).toBe(draggedFreq);
        expect(rawParameter('a', 'eq_band2_gain')).toBe(draggedGain);
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: draggedFreq, gain: draggedGain });

        await act(() => undo());
        await act(() => undo());
        await act(() => undo());
        await act(() => undo());
        await act(() => undo());
        expect(rawParameter('a', 'eq_band0_enabled')).toBeUndefined();
        expect(rawParameter('a', 'eq_band2_type')).toBeUndefined();
        expect(rawParameter('a', 'eq_band2_channel')).toBeUndefined();
        expect(rawParameter('a', 'eq_band2_q')).toBeUndefined();
        expect(getProofState('a').patch.eqBands[0]?.enabled).toBe(false);
        expect(band0Enable).toHaveAttribute('aria-pressed', 'false');
    });

    it('undoes and redoes Dynamics crossover, band knob, and Macro Threshold (4 bands in one step), rejecting non-ascending crossovers', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        const baseHistory = historyLength();

        selectSection('Dynamics');
        const lowXover = screen.getByRole('slider', { name: 'Dynamics low crossover frequency' });
        fireEvent.keyDown(lowXover, { key: 'ArrowUp' });
        fireEvent.keyUp(lowXover, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(rawParameter('a', 'dyn_xover0')).toBe(121);
        expect(getProofState('a').patch.dynCrossoverFreqs).toEqual([121, 1000, 8000]);

        setProofParamWithPatch({
            deviceId: 'a',
            key: 'dynCrossoverFreqs',
            value: [5000, 1000, 8000],
            changedParams: [{ crossoverIndex: 0 }],
        });
        expect(historyLength()).toBe(baseHistory + 1);
        expect(rawParameter('a', 'dyn_xover0')).toBe(121);
        expect(getProofState('a').patch.dynCrossoverFreqs).toEqual([121, 1000, 8000]);

        const subThreshold = screen.getByRole('slider', { name: 'Dynamics Sub threshold' });
        fireEvent.keyDown(subThreshold, { key: 'ArrowUp' });
        fireEvent.keyUp(subThreshold, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(rawParameter('a', 'dyn_band0_threshold')).toBe(-19.5);

        selectSection('Chain');
        const macroDyn = screen.getByRole('slider', { name: 'Dynamics Threshold' });
        fireEvent.keyDown(macroDyn, { key: 'ArrowUp' });
        fireEvent.keyUp(macroDyn, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 3));
        for (let band = 0; band < 4; band++) {
            expect(rawParameter('a', `dyn_band${band}_threshold`)).toBeCloseTo(
                DEFAULT_PATCH.dynBands[band]!.threshold + (band === 0 ? 1.0 : 0.5),
                10
            );
        }

        await act(() => undo());
        expect(rawParameter('a', 'dyn_band0_threshold')).toBe(-19.5);
        expect(rawParameter('a', 'dyn_band1_threshold')).toBeUndefined();
        expect(rawParameter('a', 'dyn_band2_threshold')).toBeUndefined();
        expect(rawParameter('a', 'dyn_band3_threshold')).toBeUndefined();

        await act(() => undo());
        expect(rawParameter('a', 'dyn_band0_threshold')).toBeUndefined();

        await act(() => undo());
        expect(rawParameter('a', 'dyn_xover0')).toBeUndefined();
        expect(getProofState('a').patch.dynCrossoverFreqs).toEqual([120, 1000, 8000]);

        await act(() => redo());
        expect(rawParameter('a', 'dyn_xover0')).toBe(121);
    });

    it('undoes and redoes Imager band width and Macro Width (bands 2 & 3 in one step)', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        const baseHistory = historyLength();

        selectSection('Imager');
        const band1Width = screen.getByRole('slider', { name: 'Imager Low-Mid width' });
        fireEvent.keyDown(band1Width, { key: 'ArrowUp' });
        fireEvent.keyUp(band1Width, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(rawParameter('a', 'img_width1')).toBeCloseTo(0.81, 10);

        selectSection('Chain');
        const macroImager = screen.getByRole('slider', { name: 'Imager Width' });
        fireEvent.keyDown(macroImager, { key: 'ArrowUp' });
        fireEvent.keyUp(macroImager, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(rawParameter('a', 'img_width2')).toBeCloseTo(1.01, 10);
        expect(rawParameter('a', 'img_width3')).toBeCloseTo(1.31, 10);

        await act(() => undo());
        expect(rawParameter('a', 'img_width2')).toBeUndefined();
        expect(rawParameter('a', 'img_width3')).toBeUndefined();
        expect(getProofState('a').patch.imgBandWidth).toEqual([0, 0.81, 1, 1.3]);

        await act(() => redo());
        expect(rawParameter('a', 'img_width2')).toBeCloseTo(1.01, 10);
        expect(rawParameter('a', 'img_width3')).toBeCloseTo(1.31, 10);
    });

    it('undoes and redoes Exciter band controls and Macro Drive (4 bands + enabling when all off in one step)', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        const baseHistory = historyLength();

        selectSection('Chain');
        const macroExciter = screen.getByRole('slider', { name: 'Exciter Drive' });
        fireEvent.keyDown(macroExciter, { key: 'ArrowUp' });
        fireEvent.keyUp(macroExciter, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        for (let band = 0; band < 4; band++) {
            expect(rawParameter('a', `exc_band${band}_enabled`)).toBe(1);
            expect(rawParameter('a', `exc_band${band}_drive`)).toBeCloseTo(
                DEFAULT_PATCH.excBands[band]!.drive + 0.01,
                10
            );
        }

        await act(() => undo());
        for (let band = 0; band < 4; band++) {
            expect(rawParameter('a', `exc_band${band}_enabled`)).toBeUndefined();
            expect(rawParameter('a', `exc_band${band}_drive`)).toBeUndefined();
            expect(getProofState('a').patch.excBands[band]).toEqual(DEFAULT_PATCH.excBands[band]);
        }

        await act(() => redo());
        for (let band = 0; band < 4; band++) {
            expect(rawParameter('a', `exc_band${band}_enabled`)).toBe(1);
        }

        selectSection('Exciter');
        const subToggle = screen.getByRole('button', { name: 'Sub exciter band' });
        const subTypeGroup = screen.getByRole('radiogroup', { name: 'Exciter Sub saturation type' });
        const subDrive = screen.getByRole('slider', { name: 'Exciter Sub drive' });

        fireEvent.click(subToggle);
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(rawParameter('a', 'exc_band0_enabled')).toBe(0);

        fireEvent.click(within(subTypeGroup).getByRole('radio', { name: 'Transistor' }));
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 3));
        expect(rawParameter('a', 'exc_band0_type')).toBe(2);

        fireEvent.keyDown(subDrive, { key: 'ArrowUp' });
        fireEvent.keyUp(subDrive, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 4));
        expect(rawParameter('a', 'exc_band0_drive')).toBeCloseTo(0.22, 10);

        await act(() => undo());
        expect(rawParameter('a', 'exc_band0_drive')).toBeCloseTo(0.21, 10);
        await act(() => undo());
        expect(rawParameter('a', 'exc_band0_type')).toBeUndefined();
        await act(() => undo());
        expect(rawParameter('a', 'exc_band0_enabled')).toBe(1);
    });

    it('undoes and redoes Signal Chain reorder in one step across panel, CRDT, updateDevicePatch, and bridge, and rejects invalid permutations', async () => {
        await addProofDevice('a');
        const reorderModules = vi.fn();
        registerProofDevice({ deviceId: 'a', bridge: { reorderModules, resetIntegrated: vi.fn() } });
        render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const baseHistory = historyLength();

        audioEngine.updateDevicePatch.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Move EQ later in the chain' }));

        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(getProofState('a').patch.chainOrder).toEqual([1, 0, 2, 3, 4]);
        expect(within(screen.getByRole('region', { name: 'Chain controls' })).getByRole('status')).toHaveTextContent(
            'Signal chain order: Dynamics, EQ, Imager, Exciter, Limiter'
        );
        expect(rawParameter('a', 'chain_order_0')).toBe(1);
        expect(rawParameter('a', 'chain_order_1')).toBe(0);
        expect(rawParameter('a', 'chain_order_4')).toBe(4);
        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('track', 'a', {
            chain_order_0: 1,
            chain_order_1: 0,
            chain_order_2: 2,
            chain_order_3: 3,
            chain_order_4: 4,
        });
        expect(reorderModules).toHaveBeenLastCalledWith([1, 0, 2, 3, 4]);

        reorderChain({ deviceId: 'a', order: [0, 0, 1, 2, 3] });
        expect(historyLength()).toBe(baseHistory + 1);
        expect(getProofState('a').patch.chainOrder).toEqual([1, 0, 2, 3, 4]);

        audioEngine.updateDevicePatch.mockClear();
        await act(() => undo());
        expect(rawParameter('a', 'chain_order_0')).toBeUndefined();
        expect(rawParameter('a', 'chain_order_1')).toBeUndefined();
        expect(rawParameter('a', 'chain_order_4')).toBeUndefined();
        expect(getProofState('a').patch.chainOrder).toEqual([0, 1, 2, 3, 4]);
        expect(within(screen.getByRole('region', { name: 'Chain controls' })).getByRole('status')).toHaveTextContent(
            'Signal chain order: EQ, Dynamics, Imager, Exciter, Limiter'
        );
        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('track', 'a', {
            chain_order_0: 0,
            chain_order_1: 1,
            chain_order_2: 2,
            chain_order_3: 3,
            chain_order_4: 4,
        });
        expect(reorderModules).toHaveBeenLastCalledWith([0, 1, 2, 3, 4]);

        audioEngine.updateDevicePatch.mockClear();
        await act(() => redo());
        expect(rawParameter('a', 'chain_order_0')).toBe(1);
        expect(rawParameter('a', 'chain_order_1')).toBe(0);
        expect(getProofState('a').patch.chainOrder).toEqual([1, 0, 2, 3, 4]);
        expect(audioEngine.updateDevicePatch).toHaveBeenCalledWith('track', 'a', {
            chain_order_0: 1,
            chain_order_1: 0,
            chain_order_2: 2,
            chain_order_3: 3,
            chain_order_4: 4,
        });
        expect(reorderModules).toHaveBeenLastCalledWith([1, 0, 2, 3, 4]);
    });

    it('coalesces drag previews into one undo step and creates zero undo steps when dragged back to start', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const releaseKnob = screen.getByRole('slider', { name: 'Limiter release' });
        const baseHistory = historyLength();

        beginPointerDrag(releaseKnob, 100, 1);
        fireEvent.pointerMove(releaseKnob, { pointerId: 1, clientY: 85 });
        const firstPreview = Number(releaseKnob.getAttribute('aria-valuenow'));
        expect(firstPreview).toBeGreaterThan(100);
        expect(rawParameter('a', 'lim_release')).toBeUndefined();
        expect(projectParameter('a', 'lim_release')).toBeUndefined();
        expect(historyLength()).toBe(baseHistory);
        expect(enginePlays('a', 'lim_release')).toBe(firstPreview);

        fireEvent.pointerMove(releaseKnob, { pointerId: 1, clientY: 70 });
        const secondPreview = Number(releaseKnob.getAttribute('aria-valuenow'));
        expect(secondPreview).toBeGreaterThan(firstPreview);
        expect(historyLength()).toBe(baseHistory);
        expect(enginePlays('a', 'lim_release')).toBe(secondPreview);

        fireEvent.pointerUp(releaseKnob, { pointerId: 1 });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(rawParameter('a', 'lim_release')).toBe(secondPreview);
        expect(projectParameter('a', 'lim_release')).toBe(secondPreview);

        beginPointerDrag(releaseKnob, 100, 2);
        fireEvent.pointerMove(releaseKnob, { pointerId: 2, clientY: 80 });
        const movedPreview = Number(releaseKnob.getAttribute('aria-valuenow'));
        expect(movedPreview).toBeGreaterThan(secondPreview);
        expect(enginePlays('a', 'lim_release')).toBe(movedPreview);

        fireEvent.pointerMove(releaseKnob, { pointerId: 2, clientY: 100 });
        fireEvent.pointerUp(releaseKnob, { pointerId: 2 });
        expect(historyLength()).toBe(baseHistory + 1);
        expect(rawParameter('a', 'lim_release')).toBe(secondPreview);
        expect(enginePlays('a', 'lim_release')).toBe(secondPreview);
        expect(releaseKnob).toHaveAttribute('aria-valuenow', String(secondPreview));
    });

    it('keeps A/B compare runtime-only with zero project, CRDT, or undo writes', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        const baseHistory = historyLength();
        const compare = screen.getByRole('radio', { name: 'A dry' });

        fireEvent.click(compare);
        expect(enginePlays('a', 'ab_bypass')).toBe(1);
        expect(projectParameter('a', 'ab_bypass')).toBeUndefined();
        expect(rawParameter('a', 'ab_bypass')).toBeUndefined();
        expect(historyLength()).toBe(baseHistory);
    });

    it('isolates edits on two Proof devices into separate undo steps', async () => {
        await addProofDevice('a');
        await addProofDevice('b');
        render(
            <>
                <div data-testid="proof-a">
                    <ProofPanel deviceId="a" />
                </div>
                <div data-testid="proof-b">
                    <ProofPanel deviceId="b" />
                </div>
            </>
        );
        const panelA = screen.getByTestId('proof-a');
        const panelB = screen.getByTestId('proof-b');
        const baseHistory = historyLength();

        fireEvent.click(within(panelA).getByRole('button', { name: 'EQ module' }));
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));

        fireEvent.click(within(panelB).getByRole('button', { name: 'Dynamics module' }));
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));

        expect(rawParameter('a', 'eq_bypass')).toBe(1);
        expect(rawParameter('a', 'dyn_bypass')).toBeUndefined();
        expect(rawParameter('b', 'dyn_bypass')).toBe(1);
        expect(rawParameter('b', 'eq_bypass')).toBeUndefined();

        await act(() => undo());
        expect(projectDevice('a')).toBeDefined();
        expect(projectDevice('b')).toBeDefined();
        expect(rawParameter('b', 'dyn_bypass')).toBeUndefined();
        expect(rawParameter('a', 'eq_bypass')).toBe(1);
        expect(getProofState('b').patch.dynBypassed).toBe(false);
        expect(getProofState('a').patch.eqBypassed).toBe(true);

        await act(() => undo());
        expect(projectDevice('a')).toBeDefined();
        expect(projectDevice('b')).toBeDefined();
        expect(rawParameter('a', 'eq_bypass')).toBeUndefined();
        expect(getProofState('a').patch.eqBypassed).toBe(false);
    });

    it('does not create undo steps from direct engine-only updateDeviceParam writes', async () => {
        await addProofDevice('a');
        const baseHistory = historyLength();

        updateDeviceParam(TRACK_ID, 'a', 'input_gain', 3);

        expect(historyLength()).toBe(baseHistory);
        expect(projectParameter('a', 'input_gain')).toBe(0);
        expect(rawParameter('a', 'input_gain')).toBe(0);
    });

    it('refuses a held commit when a peer changes the baseline and restores preview, preserves preview across unrelated commit and target replay, and serializes rapid clicks', async () => {
        const restoreRuntimeTracker = installRuntimeAuthorityTracker();
        try {
            await addProofDevice('a');
            render(<ProofPanel deviceId="a" />);
            selectSection('Chain');
            const inputGainKnob = screen.getByRole('slider', { name: 'Input gain' });
            const baseHistory = historyLength();

            // 1. Peer changing baseline during held drag refuses commit and restores preview.
            beginPointerDrag(inputGainKnob, 100, 1);
            fireEvent.pointerMove(inputGainKnob, { pointerId: 1, clientY: 80 });
            const heldPreview = Number(inputGainKnob.getAttribute('aria-valuenow'));
            expect(heldPreview).toBeGreaterThan(0);

            act(() => {
                mutateCrdtDoc<{ tracks: TrackStoreState }>({
                    id: 'root',
                    changeFn: (doc) => {
                        const device = doc.tracks.tracks[0]?.devices[0];
                        if (device) {
                            device.parameterValues.input_gain = -3;
                        }
                    },
                });
                trackStore.hydrate();
            });

            fireEvent.pointerUp(inputGainKnob, { pointerId: 1 });
            await waitFor(() => expect(inputGainKnob).toHaveAttribute('aria-valuenow', '-3'));
            expect(rawParameter('a', 'input_gain')).toBe(-3);
            expect(enginePlays('a', 'input_gain')).toBe(-3);
            expect(historyLength()).toBe(baseHistory);

            // 2. Active drag preview on one control survives an unrelated committed edit and target replay.
            beginPointerDrag(inputGainKnob, 100, 2);
            fireEvent.pointerMove(inputGainKnob, { pointerId: 2, clientY: 75 });
            const survivingPreview = Number(inputGainKnob.getAttribute('aria-valuenow'));
            expect(survivingPreview).toBeGreaterThan(-3);

            await act(async () => {
                await executeUserAppAction({
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'a', paramId: 'output_gain', value: -2 },
                });
                await selectProofPatch('a', { kind: 'target', target: 'broadcast' });
            });

            expect(getProofState('a').patch.outputGain).toBe(-2);
            expect(getProofState('a').patch.target).toBe('broadcast');
            expect(getProofState('a').patch.inputGain).toBe(survivingPreview);
            expect(inputGainKnob).toHaveAttribute('aria-valuenow', String(survivingPreview));

            fireEvent.pointerUp(inputGainKnob, { pointerId: 2 });
            await waitFor(() => expect(rawParameter('a', 'input_gain')).toBe(survivingPreview));
            expect(historyLength()).toBe(baseHistory + 3);

            // 3. Rapid consecutive clicks on the same device serialize into separate undo steps in order.
            selectSection('Chain');
            const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
            const firstStarted = Promise.withResolvers<void>();
            const releaseFirst = Promise.withResolvers<void>();
            const waitSpy = vi
                .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
                .mockImplementationOnce(async (transaction) => {
                    firstStarted.resolve();
                    await releaseFirst.promise;
                    return originalWait(transaction);
                });
            try {
                fireEvent.click(screen.getByRole('button', { name: 'EQ module' }));
                await firstStarted.promise;
                fireEvent.click(screen.getByRole('button', { name: 'Dynamics module' }));
                releaseFirst.resolve();

                await waitFor(() => expect(historyLength()).toBe(baseHistory + 5));
                expect(rawParameter('a', 'eq_bypass')).toBe(1);
                expect(rawParameter('a', 'dyn_bypass')).toBe(1);

                await act(() => undo());
                expect(rawParameter('a', 'dyn_bypass')).toBeUndefined();
                expect(rawParameter('a', 'eq_bypass')).toBe(1);

                await act(() => undo());
                expect(rawParameter('a', 'eq_bypass')).toBeUndefined();
            } finally {
                releaseFirst.resolve();
                waitSpy.mockRestore();
            }
            expect(notices).not.toContainEqual(expect.objectContaining({ level: 'error' }));
        } finally {
            restoreRuntimeTracker();
        }
    });

    it('preserves a new drag preview on the same parameter while an earlier commit settles', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const inputGainKnob = screen.getByRole('slider', { name: 'Input gain' });
        const baseHistory = historyLength();
        const restoreRuntimeTracker = installRuntimeAuthorityTracker();

        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const firstStarted = Promise.withResolvers<void>();
        const releaseFirst = Promise.withResolvers<void>();
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                firstStarted.resolve();
                await releaseFirst.promise;
                return originalWait(transaction);
            });

        try {
            beginPointerDrag(inputGainKnob, 100, 1);
            fireEvent.pointerMove(inputGainKnob, { pointerId: 1, clientY: 85 });
            const firstCommitValue = getProofState('a').patch.inputGain;
            expect(firstCommitValue).toBeGreaterThan(0);

            fireEvent.pointerUp(inputGainKnob, { pointerId: 1 });
            await firstStarted.promise;

            // Drag #2 starts on the same paramId while commit #1 is awaiting its CRDT write,
            // advancing the runtime write owner/sequence and revoking commit #1's runtime lease.
            act(() => {
                setProofParamWithPatch({ deviceId: 'a', key: 'inputGain', value: 6, isTransient: true });
            });
            expect(getProofState('a').patch.inputGain).toBe(6);
            expect(enginePlays('a', 'input_gain')).toBe(6);

            releaseFirst.resolve();
            await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));

            // Commit #1 settled project-only without wiping drag #2's active preview or audio value.
            expect(rawParameter('a', 'input_gain')).toBe(firstCommitValue);
            expect(getProofState('a').patch.inputGain).toBe(6);
            expect(inputGainKnob).toHaveAttribute('aria-valuenow', '6');
            expect(enginePlays('a', 'input_gain')).toBe(6);

            act(() => {
                setProofParamWithPatch({ deviceId: 'a', key: 'inputGain', value: 6, isTransient: false });
            });
            await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
            expect(rawParameter('a', 'input_gain')).toBe(6);

            await act(() => undo());
            expect(rawParameter('a', 'input_gain')).toBe(firstCommitValue);
            await act(() => undo());
            expect(rawParameter('a', 'input_gain')).toBe(0);
        } finally {
            releaseFirst.resolve();
            waitSpy.mockRestore();
            restoreRuntimeTracker();
        }
    });

    it('commits earlier edit and updates engine when a superseding drag preview is cancelled mid-flight', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const inputGainKnob = screen.getByRole('slider', { name: 'Input gain' });
        const baseHistory = historyLength();
        const restoreRuntimeTracker = installRuntimeAuthorityTracker();

        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const firstStarted = Promise.withResolvers<void>();
        const releaseFirst = Promise.withResolvers<void>();
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                firstStarted.resolve();
                await releaseFirst.promise;
                return originalWait(transaction);
            });

        try {
            beginPointerDrag(inputGainKnob, 100, 1);
            fireEvent.pointerMove(inputGainKnob, { pointerId: 1, clientY: 85 });
            const firstCommitValue = getProofState('a').patch.inputGain;
            expect(firstCommitValue).toBeGreaterThan(0);

            fireEvent.pointerUp(inputGainKnob, { pointerId: 1 });
            await firstStarted.promise;

            act(() => {
                setProofParamWithPatch({ deviceId: 'a', key: 'inputGain', value: 6, isTransient: true });
            });
            expect(getProofState('a').patch.inputGain).toBe(6);
            expect(enginePlays('a', 'input_gain')).toBe(6);

            act(() => {
                proofParamCommit.cancelHeld('a');
            });

            releaseFirst.resolve();
            await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));

            expect(rawParameter('a', 'input_gain')).toBe(firstCommitValue);
            expect(getProofState('a').patch.inputGain).toBe(firstCommitValue);
            expect(inputGainKnob).toHaveAttribute('aria-valuenow', String(firstCommitValue));
            expect(enginePlays('a', 'input_gain')).toBe(firstCommitValue);
        } finally {
            releaseFirst.resolve();
            waitSpy.mockRestore();
            restoreRuntimeTracker();
        }
    });

    it('releases EQ curve preview tokens with zero undo steps when dragged back to start', async () => {
        await addProofDevice('a');
        const { container } = render(<ProofPanel deviceId="a" />);
        selectSection('EQ');
        const canvas = container.querySelector<HTMLCanvasElement>(
            'canvas[aria-label="8-band parametric EQ frequency response"]'
        );
        if (!canvas) {
            throw new Error('Expected EQ curve canvas');
        }
        const baseHistory = historyLength();
        const peakX = eqFreqToX(250, 880);
        const peakY = eqGainToY(0, 420, 7);
        Object.defineProperties(canvas, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });

        fireEvent.pointerDown(canvas, { button: 0, clientX: peakX, clientY: peakY, pointerId: 12 });
        fireEvent.pointerMove(canvas, { clientX: peakX + 18, clientY: peakY - 50, pointerId: 12 });
        expect(proofPatchProjection.hasHeldPreview('a')).toBe(true);

        fireEvent.pointerMove(canvas, { clientX: peakX, clientY: peakY, pointerId: 12 });
        fireEvent.pointerUp(canvas, { pointerId: 12 });

        expect(historyLength()).toBe(baseHistory);
        expect(proofPatchProjection.hasHeldPreview('a')).toBe(false);
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: 250, gain: 0 });
        expect(enginePlays('a', 'eq_band2_freq')).toBe(250);
        expect(enginePlays('a', 'eq_band2_gain')).toBe(0);

        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'eq_band2_freq', value: 300 },
            });
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'eq_band2_gain', value: 2 },
            });
        });
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: 300, gain: 2 });

        await act(() => undo());
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: 300, gain: 0 });
        await act(() => redo());
        expect(getProofState('a').patch.eqBands[2]).toMatchObject({ freq: 300, gain: 2 });
    });

    it('cancels a held limiter lookahead preview when selectProofPatch loads a factory preset', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Limiter');
        const lookaheadKnob = screen.getByRole('slider', { name: 'Limiter lookahead' });

        beginPointerDrag(lookaheadKnob, 100, 3);
        fireEvent.pointerMove(lookaheadKnob, { pointerId: 3, clientY: 60 });
        expect(getProofState('a').patch.limLookahead).toBeGreaterThan(5);

        await act(async () => {
            await selectProofPatch('a', { kind: 'preset', presetId: 'cd-master' });
        });

        expect(getProofState('a').patch.presetId).toBe('cd-master');
        expect(getProofState('a').patch.limLookahead).toBe(5);
        expect(enginePlays('a', 'lim_lookahead')).toBe(5);

        const historyAfterPreset = historyLength();
        fireEvent.pointerUp(lookaheadKnob, { pointerId: 3 });
        expect(historyLength()).toBe(historyAfterPreset);
        expect(getProofState('a').patch.limLookahead).toBe(5);
    });

    it('does not restore Project A parameter values into a same-id device after switching to Project B', async () => {
        await addProofDevice('a');
        const { unmount } = render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const inputGainKnob = screen.getByRole('slider', { name: 'Input gain' });

        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const firstStarted = Promise.withResolvers<void>();
        const releaseProjectA = Promise.withResolvers<void>();
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                firstStarted.resolve();
                await releaseProjectA.promise;
                return originalWait(transaction);
            });

        try {
            beginPointerDrag(inputGainKnob, 100, 4);
            fireEvent.pointerMove(inputGainKnob, { pointerId: 4, clientY: 80 });
            fireEvent.pointerUp(inputGainKnob, { pointerId: 4 });
            await firstStarted.promise;
            const projectASettlement = proofParamCommit.settlement('a');

            unmount();
            unregisterProofDevice('a');
            resetProofForProject();

            const nextTransition = runProjectLoadTransaction();
            expect(await nextTransition.prepare()).toBe(true);
            expect(nextTransition.activate()).toBe(true);
            resetCrdtProjectAuthority('proof-param-undo-project-b');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            clearUndoHistory();
            registerHandlers();
            const projectBTracks = sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: TRACK_ID,
                        name: 'Mastering B',
                        kind: 'audio',
                        devices: [
                            {
                                id: 'a',
                                type: 'proof',
                                name: 'Proof',
                                bypassed: false,
                                parameterValues: { input_gain: -4 },
                            },
                        ],
                    },
                ],
            });
            trackStore.set({ ...defaultTrackState, tracks: projectBTracks.tracks });
            flushAutomergeStorageWrites();
            updateProofPatch({ deviceId: 'a', patch: { inputGain: -4 } });
            proofPatchProjection.ensure('a');
            audioEngine.updateDeviceParam.mockClear();

            releaseProjectA.resolve();
            await act(async () => {
                await projectASettlement?.done;
            });

            expect(getProofState('a').patch.inputGain).toBe(-4);
            expect(rawParameter('a', 'input_gain')).toBe(-4);
            expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
        } finally {
            releaseProjectA.resolve();
            waitSpy.mockRestore();
        }
    });

    it('preserves a held inputGain preview when external lim_ceiling and lim_lookahead updates reconcile', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const inputGainKnob = screen.getByRole('slider', { name: 'Input gain' });
        const baseHistory = historyLength();

        beginPointerDrag(inputGainKnob, 100, 5);
        fireEvent.pointerMove(inputGainKnob, { pointerId: 5, clientY: 75 });
        const heldGain = getProofState('a').patch.inputGain;
        expect(heldGain).toBeGreaterThan(0);

        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'lim_ceiling', value: -2.5 },
            });
            await executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'lim_lookahead', value: 8 },
            });
        });

        expect(getProofState('a').patch.limCeiling).toBe(-2.5);
        expect(getProofState('a').patch.limLookahead).toBe(8);
        expect(getProofState('a').patch.inputGain).toBe(heldGain);
        expect(inputGainKnob).toHaveAttribute('aria-valuenow', String(heldGain));
        expect(proofPatchProjection.hasHeldPreview('a')).toBe(true);

        fireEvent.pointerUp(inputGainKnob, { pointerId: 5 });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 3));

        expect(rawParameter('a', 'lim_ceiling')).toBe(-2.5);
        expect(rawParameter('a', 'lim_lookahead')).toBe(8);
        expect(rawParameter('a', 'input_gain')).toBe(heldGain);

        await act(() => undo());
        expect(rawParameter('a', 'input_gain')).toBe(0);
        expect(getProofState('a').patch.inputGain).toBe(0);
        expect(getProofState('a').patch.limCeiling).toBe(-2.5);
        expect(getProofState('a').patch.limLookahead).toBe(8);
    });

    it('undoes and redoes Chain shelf, mono below, release knobs, and module toggles', async () => {
        await addProofDevice('a');
        render(<ProofPanel deviceId="a" />);
        selectSection('Chain');
        const chain = within(screen.getByRole('region', { name: 'Chain controls' }));
        const baseHistory = historyLength();

        const lowShelf = chain.getByRole('slider', { name: 'Low shelf' });
        fireEvent.keyDown(lowShelf, { key: 'ArrowUp' });
        fireEvent.keyUp(lowShelf, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 1));
        expect(rawParameter('a', 'eq_band1_gain')).toBe(0.5);
        expect(enginePlays('a', 'eq_band1_gain')).toBe(0.5);

        const highShelf = chain.getByRole('slider', { name: 'High shelf' });
        fireEvent.keyDown(highShelf, { key: 'ArrowDown' });
        fireEvent.keyUp(highShelf, { key: 'ArrowDown' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 2));
        expect(rawParameter('a', 'eq_band6_gain')).toBe(-0.5);
        expect(enginePlays('a', 'eq_band6_gain')).toBe(-0.5);

        const monoBelow = chain.getByRole('slider', { name: 'Mono below' });
        fireEvent.keyDown(monoBelow, { key: 'ArrowUp' });
        fireEvent.keyUp(monoBelow, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 3));
        expect(rawParameter('a', 'img_mono_bass_freq')).toBe(81);
        expect(enginePlays('a', 'img_mono_bass_freq')).toBe(81);

        const release = chain.getByRole('slider', { name: 'Limiter Release' });
        fireEvent.keyDown(release, { key: 'ArrowUp' });
        fireEvent.keyUp(release, { key: 'ArrowUp' });
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 4));
        expect(rawParameter('a', 'lim_release')).toBe(101);
        expect(enginePlays('a', 'lim_release')).toBe(101);

        const eqToggle = chain.getByRole('button', { name: 'EQ module' });
        fireEvent.click(eqToggle);
        await waitFor(() => expect(historyLength()).toBe(baseHistory + 5));
        expect(rawParameter('a', 'eq_bypass')).toBe(1);
        expect(eqToggle).toHaveAttribute('aria-pressed', 'false');

        await act(() => undo());
        expect(rawParameter('a', 'eq_bypass')).toBeUndefined();
        expect(eqToggle).toHaveAttribute('aria-pressed', 'true');

        await act(() => undo());
        expect(rawParameter('a', 'lim_release')).toBeUndefined();
        expect(getProofState('a').patch.limRelease).toBe(100);

        await act(() => undo());
        expect(rawParameter('a', 'img_mono_bass_freq')).toBeUndefined();
        expect(getProofState('a').patch.imgMonoBassFreq).toBe(80);

        await act(() => undo());
        expect(rawParameter('a', 'eq_band6_gain')).toBeUndefined();
        expect(getProofState('a').patch.eqBands[6]?.gain).toBe(0);

        await act(() => undo());
        expect(rawParameter('a', 'eq_band1_gain')).toBeUndefined();
        expect(getProofState('a').patch.eqBands[1]?.gain).toBe(0);

        await act(() => redo());
        expect(rawParameter('a', 'eq_band1_gain')).toBe(0.5);
        expect(getProofState('a').patch.eqBands[1]?.gain).toBe(0.5);
    });
});
