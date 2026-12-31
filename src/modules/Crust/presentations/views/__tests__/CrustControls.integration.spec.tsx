import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeUserAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import {
    crustMeterStore,
    crustStore,
    getCrustMeters,
    getCrustState,
    INITIAL_METERS,
    updateCrustMeters,
} from '../../../stores/crustStore';
import { paramBatcher } from '../../../useCases/crustParamBridge/helpers';
import { crustParameterPersistencePort } from '../../../useCases/crustParameterPersistencePort';
import { getCrustHandlers } from '../../../useCases/getCrustHandlers';
import { CrustPanel } from '../CrustPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const audioEngine = vi.hoisted(() => ({ updateDeviceParam: vi.fn() }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: audioEngine.updateDeviceParam,
    // The Routing pictures are computed at the session's rate, and no engine is composed here.
    getAudioSampleRate: () => 48_000,
}));

function crustTracks() {
    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'master',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'crust-a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: { attack: 0, release: 0, attackAuto: 1, releaseAuto: 1 },
                        deviceState: { version: 1, data: { unrelated: 'preserve-a' } },
                    },
                    {
                        id: 'crust-b',
                        name: 'Crust B',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: {},
                        deviceState: { version: 1, data: { unrelated: 'preserve-b' } },
                    },
                ],
            },
        ],
    }).tracks;
}

function projectDevice(deviceId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
}

function projectParameter(deviceId: string, parameter: string): number | undefined {
    return projectDevice(deviceId)?.parameterValues?.[parameter];
}

function rawDevice(deviceId: string) {
    const root = getCrdtDoc<{ tracks: { tracks: NonNullable<typeof trackStore.value>['tracks'] } }>('root');
    return root?.tracks.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
}

function rawParameter(deviceId: string, parameter: string): number | undefined {
    return rawDevice(deviceId)?.parameterValues[parameter];
}

function selectSection(name: string): void {
    const selector = screen.getByRole('combobox', { name: 'Crust section' });
    fireEvent.change(selector, { target: { value: name } });
    expect(selector).toHaveValue(name);
}

function selectView(name: 'Limiter' | 'Routing'): void {
    const tab = screen.getByRole('tab', { name });
    fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-selected', 'true');
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

async function expectCrustParameter(deviceId: string, parameter: string, value: number): Promise<void> {
    await waitFor(() => expect(projectParameter(deviceId, parameter)).toBe(value));
}

describe('Crust rendered project controls', () => {
    beforeEach(async () => {
        crustParameterPersistencePort.configure(persistBridgedDeviceParameter);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        setNotificationEventBus(
            createEventBus<{
                'ui.notify': NotifyPayload;
                'ui.confirm': ConfirmPayload;
                'ui.prompt': PromptPayload;
            }>()
        );
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Crust control integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getCrustHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
        crustStore.set({});
        crustMeterStore.set({});
        audioEngine.updateDeviceParam.mockClear();
        paramBatcher.cancelAll();
        trackStore.set({ ...defaultTrackState, tracks: crustTracks() });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        paramBatcher.cancelAll();
        clearHandlerRegistry();
        crustStore.set({});
        crustMeterStore.set({});
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
    });

    it('preserves the legacy device action and rehydrates its state without changing the visible section', async () => {
        const panel = render(<CrustPanel deviceId="crust-a" />);
        selectSection('Saturation');
        const selector = screen.getByRole('combobox', { name: 'Crust section' });
        const sibling = structuredClone(rawDevice('crust-b'));
        const original = structuredClone(rawDevice('crust-a'));
        expect(original?.deviceState).toEqual({ version: 1, data: { unrelated: 'preserve-a' } });
        expect(sibling?.deviceState).toEqual({ version: 1, data: { unrelated: 'preserve-b' } });

        const legacyChoices = [
            [2, 'shape'],
            [3, 'build'],
            [4, 'route'],
            [5, 'lab'],
            [1, 'play'],
        ] as const;
        for (const [level, tier] of legacyChoices) {
            await act(async () => {
                await executeUserAppAction({
                    type: 'setDeviceState',
                    payload: {
                        deviceId: 'crust-a',
                        state: { version: 1, data: { ...original?.deviceState?.data, disclosureTier: tier } },
                    },
                });
            });
            expect(getCrustState('crust-a').patch.uiLevel).toBe(level);
            expect(rawDevice('crust-a')?.deviceState).toEqual({
                version: 1,
                data: { unrelated: 'preserve-a', disclosureTier: tier },
            });
            expect(rawDevice('crust-a')?.parameterValues).toEqual(original?.parameterValues);
            expect(rawDevice('crust-b')).toEqual(sibling);
            expect(projectDevice('crust-a')).toEqual(rawDevice('crust-a'));
            expect(selector).toHaveValue('Saturation');
            expect(screen.getByRole('switch', { name: 'Saturation' })).toBeVisible();
        }

        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: 'crust-b',
                    state: { version: 1, data: { unrelated: 'preserve-b', disclosureTier: 'shape' } },
                },
            });
        });
        expect(rawDevice('crust-b')?.deviceState).toEqual({
            version: 1,
            data: { unrelated: 'preserve-b', disclosureTier: 'shape' },
        });
        expect(rawDevice('crust-a')?.deviceState).toEqual({
            version: 1,
            data: { unrelated: 'preserve-a', disclosureTier: 'play' },
        });
        expect(captureUndoHistory().past).toHaveLength(0);
        expect(selector).toHaveValue('Saturation');

        panel.unmount();
        crustStore.set({});
        render(<CrustPanel deviceId="crust-b" />);
        expect(getCrustState('crust-b').patch.uiLevel).toBe(2);
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        expect(screen.getByRole('switch', { name: 'Attack auto' })).toBeVisible();
    });

    it('opens every named section and view without editing the project, engine, or history', () => {
        render(<CrustPanel deviceId="crust-a" />);
        const devicesBefore = structuredClone([rawDevice('crust-a'), rawDevice('crust-b')]);
        const historyBefore = captureUndoHistory();
        const limiterWitness = () => screen.getByRole('switch', { name: 'Attack auto' });
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        expect(limiterWitness()).toBeVisible();

        const sections = [
            ['Saturation', () => screen.getByRole('switch', { name: 'Saturation' })],
            ['Loudness', () => screen.getByRole('group', { name: 'Loudness statistics' })],
            ['Limiter', limiterWitness],
        ] as const;
        for (const [name, findWitness] of sections) {
            selectSection(name);
            expect(findWitness()).toBeVisible();
            expect(screen.getByRole('group', { name: 'Limiter algorithm' })).toBeVisible();
        }

        selectView('Routing');
        expect(choice('Limiter style', 'Transparent')).toBeVisible();
        expect(choice('Bands', '3 bands')).toBeVisible();
        expect(screen.getByRole('group', { name: 'Dither mode' })).toBeVisible();
        selectView('Limiter');
        expect(limiterWitness()).toBeVisible();

        expect([rawDevice('crust-a'), rawDevice('crust-b')]).toEqual(devicesBefore);
        expect([projectDevice('crust-a'), projectDevice('crust-b')]).toEqual(devicesBefore);
        expect(captureUndoHistory()).toEqual(historyBefore);
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('toggles attack-auto and release-auto independently of their manual times', async () => {
        // Covers the independent Attack-auto and Release-auto switches with
        // the real panel, project eligibility and store-backed rendered state.
        render(<CrustPanel deviceId="crust-a" />);
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');

        const attack = screen.getByRole('switch', { name: 'Attack auto' });
        const release = screen.getByRole('switch', { name: 'Release auto' });
        await waitFor(() => {
            expect(attack).toHaveAttribute('aria-pressed', 'true');
            expect(release).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.attack).toBe(0);
            expect(getCrustState('crust-a').patch.release).toBe(0);
        });

        fireEvent.click(attack);
        await waitFor(() => expect(attack).toHaveAttribute('aria-pressed', 'false'));
        expect(getCrustState('crust-a').patch).toMatchObject({
            attackAuto: false,
            attack: 0,
            releaseAuto: true,
            release: 0,
        });
        await expectCrustParameter('crust-a', 'attackAuto', 0);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'attackAuto', 0)
        );
        expect(getCrustState('crust-b').patch).toMatchObject({ attackAuto: true, releaseAuto: true });

        fireEvent.click(attack);
        await waitFor(() => expect(attack).toHaveAttribute('aria-pressed', 'true'));
        expect(getCrustState('crust-a').patch).toMatchObject({
            attackAuto: true,
            attack: 0,
            releaseAuto: true,
            release: 0,
        });
        await expectCrustParameter('crust-a', 'attackAuto', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'attackAuto', 1)
        );

        fireEvent.click(release);
        await waitFor(() => expect(release).toHaveAttribute('aria-pressed', 'false'));
        expect(getCrustState('crust-a').patch).toMatchObject({
            attackAuto: true,
            attack: 0,
            releaseAuto: false,
            release: 0,
        });
        await expectCrustParameter('crust-a', 'releaseAuto', 0);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'releaseAuto', 0)
        );
        expect(getCrustState('crust-b').patch).toMatchObject({ attackAuto: true, releaseAuto: true });

        fireEvent.click(release);
        await waitFor(() => expect(release).toHaveAttribute('aria-pressed', 'true'));
        expect(getCrustState('crust-a').patch).toMatchObject({
            attackAuto: true,
            attack: 0,
            releaseAuto: true,
            release: 0,
        });
        await expectCrustParameter('crust-a', 'releaseAuto', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'releaseAuto', 1)
        );
    });

    it('updates Release and Lookahead through their own keyboard controls', async () => {
        // Covers the Release-time and Lookahead ArrowUp value obligations with
        // real Crust widgets and project state. The Attack-time E2E remains the
        // browser rotary-keyboard witness.
        render(<CrustPanel deviceId="crust-a" />);
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');

        const releaseLabel = screen.getByText('Release', { exact: true });
        const releaseContainer = releaseLabel.parentElement;
        if (!releaseContainer) {
            throw new Error('Release timing control has no owner container');
        }
        const release = within(releaseContainer).getByRole('slider');
        expect(release).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(release, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(release).toHaveAttribute('aria-valuenow', '5');
            expect(getCrustState('crust-a').patch.release).toBe(5);
            expect(getCrustState('crust-a').patch.releaseAuto).toBe(true);
            expect(getCrustState('crust-a').patch.lookahead).toBe(2);
        });
        await expectCrustParameter('crust-a', 'release', 5);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'release',
                5,
                expect.any(Symbol)
            )
        );

        const lookaheadLabel = screen.getByText('Lookahead', { exact: true });
        const lookaheadContainer = lookaheadLabel.parentElement;
        if (!lookaheadContainer) {
            throw new Error('Lookahead timing control has no owner container');
        }
        const lookahead = within(lookaheadContainer).getByRole('slider');
        expect(lookahead).toHaveAttribute('aria-valuenow', '2');
        fireEvent.keyDown(lookahead, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(lookahead).toHaveAttribute('aria-valuenow', '2.1');
            expect(getCrustState('crust-a').patch.lookahead).toBe(2.1);
            expect(getCrustState('crust-a').patch.release).toBe(5);
            expect(getCrustState('crust-a').patch.releaseAuto).toBe(true);
        });
        await expectCrustParameter('crust-a', 'lookahead', 2.1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'lookahead',
                2.1,
                expect.any(Symbol)
            )
        );
    });

    it('commits the Output ceiling number input to its device parameter', async () => {
        // Covers the Output ceiling number-input edit and project action contract.
        render(<CrustPanel deviceId="crust-a" />);
        const ceiling = screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' });
        expect(ceiling).toHaveValue(-0.3);
        fireEvent.focus(ceiling);
        expect(rawParameter('crust-a', 'ceiling')).toBeUndefined();
        fireEvent.change(ceiling, { target: { value: '-2' } });

        await waitFor(() => {
            expect(ceiling).toHaveValue(-2);
            expect(getCrustState('crust-a').patch).toMatchObject({
                attack: 0,
                attackAuto: true,
                release: 0,
                releaseAuto: true,
                ceiling: -2,
            });
        });
        expect(rawParameter('crust-a', 'ceiling')).toBeUndefined();
        expect(projectParameter('crust-a', 'ceiling')).toBeUndefined();
        fireEvent.keyDown(ceiling, { key: 'Enter' });
        fireEvent.blur(ceiling);
        await expectCrustParameter('crust-a', 'ceiling', -2);
        expect(rawParameter('crust-a', 'ceiling')).toBe(-2);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'ceiling',
                -2,
                expect.any(Symbol)
            )
        );
        expect(projectParameter('crust-b', 'ceiling')).toBeUndefined();
    });

    it('routes Link Trans Home and End through the real Radix slider', async () => {
        // Covers the Radix Slider Home/End contract rather than substituting
        // RotaryKnob keyboard behavior.
        render(<CrustPanel deviceId="crust-a" />);
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        const link = screen.getByRole('slider', { name: 'Link Trans' });
        expect(link).toHaveAttribute('aria-valuenow', '100');

        fireEvent.keyDown(link, { key: 'Home' });
        await waitFor(() => {
            expect(link).toHaveAttribute('aria-valuenow', '0');
            expect(getCrustState('crust-a').patch.channelLinkTransient).toBe(0);
        });
        await expectCrustParameter('crust-a', 'channelLinkTransient', 0);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'channelLinkTransient',
                0,
                expect.any(Symbol)
            )
        );

        fireEvent.keyDown(link, { key: 'End' });
        await waitFor(() => {
            expect(link).toHaveAttribute('aria-valuenow', '100');
            expect(getCrustState('crust-a').patch.channelLinkTransient).toBe(100);
        });
        await expectCrustParameter('crust-a', 'channelLinkTransient', 100);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'channelLinkTransient',
                100,
                expect.any(Symbol)
            )
        );
        expect(getCrustState('crust-a').patch.channelLinkRelease).toBe(100);
    });

    it('updates Input gain through CrustGainStrip and refreshes the Push readout', async () => {
        // Covers the CrustGainStrip keyboard handler and its panel store projection.
        render(<CrustPanel deviceId="crust-a" />);
        const gain = screen.getByRole('slider', { name: 'Input gain' });
        expect(gain).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(gain, { key: 'ArrowUp' });

        await waitFor(() => {
            expect(gain).toHaveAttribute('aria-valuenow', '0.1');
            expect(getCrustState('crust-a').patch).toMatchObject({ gain: 0.1, attackAuto: true, releaseAuto: true });
            expect(screen.getByText('0.1 dB', { exact: true })).toBeVisible();
        });
        await expectCrustParameter('crust-a', 'gain', 0.1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'gain',
                0.1,
                expect.any(Symbol)
            )
        );
    });

    it('selects OS off and clears the 4x chip in patch and project state', async () => {
        // Covers the OS off selection and its project parameter encoding.
        render(<CrustPanel deviceId="crust-a" />);
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        const fourTimes = screen.getByRole('button', { name: '4×' });
        const off = screen.getByRole('button', { name: 'OS off' });
        expect(fourTimes).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(off);
        await waitFor(() => {
            expect(off).toHaveAttribute('aria-pressed', 'true');
            expect(fourTimes).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.oversampling).toBe(1);
            expect(getCrustState('crust-a').patch.truePeak).toBe(true);
        });
        await expectCrustParameter('crust-a', 'oversampling', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'oversampling',
                1,
                expect.any(Symbol)
            )
        );
    });

    it('round-trips True peak without changing oversampling or another device', async () => {
        // Covers the True peak control's round-trip state and engine parameter.
        render(<CrustPanel deviceId="crust-a" />);
        const truePeak = screen.getByRole('button', { name: 'True peak' });
        expect(truePeak).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(truePeak);
        await waitFor(() => {
            expect(truePeak).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.truePeak).toBe(false);
        });
        await expectCrustParameter('crust-a', 'truePeak', 0);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'truePeak', 0)
        );

        fireEvent.click(truePeak);
        await waitFor(() => {
            expect(truePeak).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.truePeak).toBe(true);
        });
        await expectCrustParameter('crust-a', 'truePeak', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'truePeak', 1)
        );
        expect(getCrustState('crust-a').patch.oversampling).toBe(4);
        expect(getCrustState('crust-b').patch.truePeak).toBe(true);
        expect(getCrustState('crust-b').patch.oversampling).toBe(4);
    });

    it('round-trips the title row A=B and Delta keys', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        const unity = screen.getByRole('button', { name: 'A=B' });
        const delta = screen.getByRole('button', { name: 'Delta' });
        expect(unity).not.toHaveAttribute('aria-pressed', 'true');
        expect(delta).not.toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(unity);
        await waitFor(() => {
            expect(unity).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.unityGain).toBe(true);
        });
        await expectCrustParameter('crust-a', 'unityGain', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'unityGain', 1)
        );
        expect(getCrustState('crust-a').patch.deltaListen).toBe(false);

        fireEvent.click(unity);
        await waitFor(() => {
            expect(unity).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.unityGain).toBe(false);
        });
        await expectCrustParameter('crust-a', 'unityGain', 0);

        fireEvent.click(delta);
        await waitFor(() => {
            expect(delta).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.deltaListen).toBe(true);
        });
        await expectCrustParameter('crust-a', 'deltaListen', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'deltaListen', 1)
        );
        expect(getCrustState('crust-a').patch.unityGain).toBe(false);

        fireEvent.click(delta);
        await waitFor(() => {
            expect(delta).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.deltaListen).toBe(false);
        });
        await expectCrustParameter('crust-a', 'deltaListen', 0);
        expect(getCrustState('crust-b').patch).toMatchObject({ unityGain: false, deltaListen: false });
    });

    it('selects YouTube by name and persists its separate ceiling value', async () => {
        // Selects a named streaming target. Preset identity is store-only;
        // ceiling remains the distinct engine/project parameter.
        render(<CrustPanel deviceId="crust-a" />);
        const target = screen.getByRole('button', { name: 'Loudness target: Spotify / Apple Music, -14 LUFS' });
        expect(getCrustState('crust-a').patch.streamingPreset).toBe('spotify');
        expect(getCrustState('crust-a').patch.ceiling).toBe(-0.3);

        fireEvent.keyDown(target, { key: 'Enter' });
        fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: /YouTube/ }));

        await waitFor(() => {
            expect(getCrustState('crust-a').patch.streamingPreset).toBe('youtube');
            expect(getCrustState('crust-a').patch.ceiling).toBe(-1);
            expect(target).toHaveTextContent('YouTube');
            expect(target).toHaveAccessibleName('Loudness target: YouTube, -14 LUFS');
        });
        fireEvent.keyDown(target, { key: 'Enter' });
        expect(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: /YouTube/ })).toHaveAttribute(
            'aria-checked',
            'true'
        );
        await expectCrustParameter('crust-a', 'ceiling', -1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'ceiling',
                -1,
                expect.any(Symbol)
            )
        );
        expect(projectParameter('crust-b', 'ceiling')).toBeUndefined();
    });

    it('projects the Punchy style coupling and the Dynamic description', async () => {
        // Covers the Punchy style key and Dynamic algorithm projections.
        render(<CrustPanel deviceId="crust-a" />);
        selectView('Routing');
        const punchy = choice('Limiter style', 'Punchy');
        expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'true');
        audioEngine.updateDeviceParam.mockClear();

        fireEvent.click(punchy);
        await waitFor(() => {
            expect(punchy).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch).toMatchObject({ style: 'punchy', algorithm: 'punchy' });
        });
        await expectCrustParameter('crust-a', 'style', 1);
        await expectCrustParameter('crust-a', 'algorithm', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'style', 1)
        );

        selectView('Limiter');
        expect(screen.getByRole('combobox', { name: 'Crust section' })).toHaveValue('Limiter');
        expect(choice('Limiter algorithm', 'Punchy')).toHaveAttribute('aria-pressed', 'true');
        const dynamic = screen.getByRole('button', { name: 'Dynamic' });
        fireEvent.click(dynamic);
        await waitFor(() => {
            expect(dynamic).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByText('Enhances transients')).toBeVisible();
            expect(getCrustState('crust-a').patch).toMatchObject({ style: 'punchy', algorithm: 'dynamic' });
        });
        await expectCrustParameter('crust-a', 'algorithm', 2);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'algorithm', 2)
        );
        expect(projectParameter('crust-b', 'style')).toBeUndefined();
        expect(projectParameter('crust-b', 'algorithm')).toBeUndefined();
    });

    it('enables saturation and changes its transfer curve', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        selectSection('Saturation');

        const saturation = screen.getByRole('switch', { name: 'Saturation' });
        const tape = screen.getByRole('button', { name: 'Tape' });
        expect(saturation).toHaveAttribute('aria-checked', 'false');
        expect(tape).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Soft' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(saturation);
        await waitFor(() => {
            expect(saturation).toHaveAttribute('aria-checked', 'true');
            expect(tape).toBeEnabled();
            expect(getCrustState('crust-a').patch.satEnabled).toBe(true);
        });
        await expectCrustParameter('crust-a', 'satEnabled', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'satEnabled', 1)
        );

        fireEvent.click(tape);
        await waitFor(() => {
            expect(tape).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('button', { name: 'Soft' })).not.toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByLabelText('Saturation transfer curve: tape')).toBeInTheDocument();
            expect(getCrustState('crust-a').patch).toMatchObject({ satEnabled: true, satAlgorithm: 'tape' });
        });
        await expectCrustParameter('crust-a', 'satAlgorithm', 2);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'satAlgorithm', 2)
        );

        expect(projectParameter('crust-b', 'satAlgorithm')).toBeUndefined();
        expect(getCrustState('crust-b').patch.deltaListen).toBe(false);
    });

    it('uses the real saturation Drive and Mix rotary keyboard controls', async () => {
        // Covers both saturation ArrowUp value changes using actual rotary widgets.
        render(<CrustPanel deviceId="crust-a" />);
        selectSection('Saturation');
        fireEvent.click(screen.getByRole('switch', { name: 'Saturation' }));
        await waitFor(() => expect(getCrustState('crust-a').patch.satEnabled).toBe(true));

        const driveLabel = screen.getByText('Drive', { exact: true });
        const driveControl = driveLabel.parentElement;
        if (!driveControl) {
            throw new Error('Saturation Drive knob has no caption owner');
        }
        const drive = within(driveControl).getByRole('slider');
        expect(drive).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(drive, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(drive).toHaveAttribute('aria-valuenow', '0.1');
            expect(getCrustState('crust-a').patch.satDrive).toBe(0.1);
        });
        await expectCrustParameter('crust-a', 'satDrive', 0.1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'satDrive',
                0.1,
                expect.any(Symbol)
            )
        );

        const mixLabel = screen.getByText('Mix', { exact: true });
        const mixControl = mixLabel.parentElement;
        if (!mixControl) {
            throw new Error('Saturation Mix knob has no caption owner');
        }
        const mix = within(mixControl).getByRole('slider');
        expect(mix).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(mix, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(mix).toHaveAttribute('aria-valuenow', '1');
            expect(getCrustState('crust-a').patch.satMix).toBe(1);
            expect(getCrustState('crust-a').patch.satDrive).toBe(0.1);
        });
        await expectCrustParameter('crust-a', 'satMix', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'satMix',
                1,
                expect.any(Symbol)
            )
        );
        expect(projectParameter('crust-b', 'satMix')).toBeUndefined();
    });

    it('projects Routing multiband, stereo, sidechain HPF, dither, and output depth actions', async () => {
        // Covers each Routing and Dither control's selected value and parameter mapping.
        render(<CrustPanel deviceId="crust-a" />);
        selectView('Routing');

        const wide = choice('Bands', 'Wideband');
        const threeBand = choice('Bands', '3 bands');
        fireEvent.click(threeBand);
        await waitFor(() => {
            expect(threeBand).toHaveAttribute('aria-pressed', 'true');
            expect(wide).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.multiBand).toBe('3band');
        });
        await expectCrustParameter('crust-a', 'multiBand', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'multiBand', 1)
        );

        const stereo = choice('Stereo mode', 'Stereo');
        const midSide = choice('Stereo mode', 'Mid/Side');
        fireEvent.click(midSide);
        await waitFor(() => {
            expect(midSide).toHaveAttribute('aria-pressed', 'true');
            expect(stereo).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.stereoMode).toBe('ms');
        });
        await expectCrustParameter('crust-a', 'stereoMode', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'stereoMode', 1)
        );

        selectView('Limiter');
        const sidechainLabel = screen.getByText('SC HPF', { exact: true });
        const sidechainGroup = sidechainLabel.parentElement;
        const sidechainSwitch = document.getElementById('crust-sc-hpf');
        if (!sidechainGroup || !sidechainSwitch) {
            throw new Error('Sidechain HPF controls are missing their labeled group');
        }
        expect(sidechainSwitch).toHaveAttribute('aria-checked', 'false');
        expect(within(sidechainGroup).queryByRole('slider')).toBeNull();
        fireEvent.click(sidechainSwitch);
        await waitFor(() => expect(sidechainSwitch).toHaveAttribute('aria-checked', 'true'));
        const hpf = within(sidechainGroup).getByRole('slider');
        expect(hpf).toHaveAttribute('aria-valuenow', '60');
        fireEvent.keyDown(hpf, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(hpf).toHaveAttribute('aria-valuenow', '61');
            expect(getCrustState('crust-a').patch.scHpfFreq).toBe(61);
            expect(getCrustState('crust-a').patch.scHpfEnabled).toBe(true);
        });
        await expectCrustParameter('crust-a', 'scHpfEnabled', 1);
        await expectCrustParameter('crust-a', 'scHpfFreq', 61);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'scHpfFreq',
                61,
                expect.any(Symbol)
            )
        );

        selectView('Routing');
        const ditherOff = choice('Dither mode', 'Off');
        const powr2 = choice('Dither mode', 'POW-R 2');
        expect(ditherOff).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(powr2);
        await waitFor(() => {
            expect(powr2).toHaveAttribute('aria-pressed', 'true');
            expect(ditherOff).toHaveAttribute('aria-pressed', 'false');
            expect(getCrustState('crust-a').patch.dither).toBe('powr2');
        });
        await expectCrustParameter('crust-a', 'dither', 4);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'dither', 4)
        );

        const depth24 = screen.getByRole('button', { name: '24-bit' });
        const depth32 = screen.getByRole('button', { name: '32-bit' });
        expect(depth24).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(depth32);
        await waitFor(() => {
            expect(depth32).toHaveAttribute('aria-pressed', 'true');
            expect(depth24).not.toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch).toMatchObject({ dither: 'powr2', outputBitDepth: 32 });
        });
        await expectCrustParameter('crust-a', 'outputBitDepth', 32);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'outputBitDepth',
                32,
                expect.any(Symbol)
            )
        );
        expect(projectParameter('crust-b', 'multiBand')).toBeUndefined();
        expect(getCrustState('crust-b').patch.stereoMode).toBe('stereo');
    });

    it('resets the panel meters from held values without changing the patch or another device', async () => {
        // Covers Reset from held readings back to the displayed floor.
        updateCrustMeters('crust-a', {
            grDb: -8,
            inputDb: -12,
            outputDb: -10,
            lufsIntegrated: -9,
            lufsShortTerm: -7,
            lufsMomentary: -6,
            lra: 11,
            truepeakMax: -0.2,
            truepeakExceeded: true,
        });
        updateCrustMeters('crust-b', { outputDb: -6, lufsIntegrated: -15, truepeakMax: -2, truepeakExceeded: true });
        render(<CrustPanel deviceId="crust-a" />);
        const reset = screen.getByRole('button', { name: 'Reset' });
        const peakMeter = screen.getByRole('meter', { name: 'Processed peak' });
        expect(reset).toBeEnabled();
        expect(screen.getByLabelText('Integrated LUFS: -9.0')).toHaveTextContent('-9.0');
        expect(peakMeter).toHaveAttribute('aria-valuenow', '-10');
        const patch = getCrustState('crust-a').patch;

        fireEvent.click(reset);

        await waitFor(() => {
            expect(getCrustMeters('crust-a')).toEqual(INITIAL_METERS);
            expect(screen.getByLabelText('Integrated LUFS: -100.0')).toHaveTextContent('—');
            expect(peakMeter).toHaveAttribute('aria-valuetext', 'Below meter floor');
            expect(screen.getByRole('combobox', { name: 'Crust section' })).toBeVisible();
            expect(reset).toBeEnabled();
        });
        expect(getCrustState('crust-a').patch).toBe(patch);
        expect(getCrustMeters('crust-b')).toMatchObject({ outputDb: -6, lufsIntegrated: -15, truepeakMax: -2 });
        expect(audioEngine.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('resets only the true-peak hold and pushes the reset to the eligible engine target', async () => {
        // Covers the held true-peak reset's store and engine actions.
        updateCrustMeters('crust-a', {
            outputDb: -8,
            lufsIntegrated: -9,
            lufsShortTerm: -7,
            truepeakMax: -0.2,
            truepeakExceeded: true,
        });
        updateCrustMeters('crust-b', { truepeakMax: -2, truepeakExceeded: true });
        render(<CrustPanel deviceId="crust-a" />);
        const reset = screen.getByRole('button', { name: 'Reset true peak indicator' });
        expect(screen.getByText('Clip', { exact: true })).toBeVisible();
        expect(reset).toBeVisible();
        audioEngine.updateDeviceParam.mockClear();

        fireEvent.click(reset);

        await waitFor(() => {
            expect(getCrustMeters('crust-a')).toMatchObject({
                outputDb: -8,
                lufsIntegrated: -9,
                lufsShortTerm: -7,
                truepeakMax: -100,
                truepeakExceeded: false,
            });
            expect(screen.getByText('Clear', { exact: true })).toBeVisible();
            expect(screen.queryByText('Clip', { exact: true })).toBeNull();
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'resetTruePeak', 1);
            expect(screen.getByRole('combobox', { name: 'Crust section' })).toBeVisible();
        });
        expect(getCrustMeters('crust-b')).toMatchObject({ truepeakMax: -2, truepeakExceeded: true });
        expect(getCrustState('crust-a').patch).toMatchObject({ ceiling: -0.3, truePeak: true });
    });
});
