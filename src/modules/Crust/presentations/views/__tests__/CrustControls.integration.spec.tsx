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
    deleteCrustMeters,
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

const audioEngine = vi.hoisted(() => ({ updateDeviceParam: vi.fn(), updateDeviceBypass: vi.fn() }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
    updateDeviceParam: audioEngine.updateDeviceParam,
    updateDeviceBypass: audioEngine.updateDeviceBypass,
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

function selectView(name: 'Limiter' | 'Routing'): void {
    const tab = screen.getByRole('tab', { name });
    fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-selected', 'true');
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

function expectNoReadouts(): void {
    for (const name of ['Over target', 'Loudness range', 'Shaved off', 'True peak']) {
        expect(screen.getByRole('definition', { name }), name).toHaveTextContent('—');
    }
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
        vi.useRealTimers();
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

    it('preserves the legacy device action and rehydrates its state without changing the open view', async () => {
        const panel = render(<CrustPanel deviceId="crust-a" />);
        selectView('Routing');
        const openTab = screen.getByRole('tab', { name: 'Routing' });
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
            expect(openTab).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('group', { name: 'Bands' })).toBeVisible();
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
        expect(openTab).toHaveAttribute('aria-selected', 'true');

        panel.unmount();
        crustStore.set({});
        render(<CrustPanel deviceId="crust-b" />);
        expect(getCrustState('crust-b').patch.uiLevel).toBe(2);
        expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('button', { name: 'Attack auto' })).toBeVisible();
    });

    it('opens both views without editing the project, engine, or history', () => {
        render(<CrustPanel deviceId="crust-a" />);
        const devicesBefore = structuredClone([rawDevice('crust-a'), rawDevice('crust-b')]);
        const historyBefore = captureUndoHistory();
        const limiterWitness = () => screen.getByRole('button', { name: 'Attack auto' });
        expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
        expect(limiterWitness()).toBeVisible();
        expect(screen.getByRole('button', { name: 'Saturation' })).toBeVisible();
        expect(screen.getByRole('group', { name: 'Limiter algorithm' })).toBeVisible();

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
        // Covers the independent Attack-auto and Release-auto keys with
        // the real panel, project eligibility and store-backed rendered state.
        render(<CrustPanel deviceId="crust-a" />);

        const attack = screen.getByRole('button', { name: 'Attack auto' });
        const release = screen.getByRole('button', { name: 'Release auto' });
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'attackAuto',
                0,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'attackAuto',
                1,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'releaseAuto',
                0,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'releaseAuto',
                1,
                expect.any(Symbol)
            )
        );
    });

    it('updates Release and Lookahead through their own keyboard controls', async () => {
        // Covers the Release-time and Lookahead ArrowUp value obligations with
        // real Crust widgets and project state. The Attack-time E2E remains the
        // browser rotary-keyboard witness.
        render(<CrustPanel deviceId="crust-a" />);
        const release = screen.getByRole('slider', { name: 'Release' });
        expect(release).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'Release auto' }));
        await waitFor(() => expect(release).not.toHaveAttribute('aria-disabled', 'true'));

        expect(release).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(release, { key: 'ArrowUp' });
        fireEvent.keyUp(release, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(release).toHaveAttribute('aria-valuenow', '5');
            expect(getCrustState('crust-a').patch.release).toBe(5);
            expect(getCrustState('crust-a').patch.releaseAuto).toBe(false);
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

        const lookahead = screen.getByRole('slider', { name: 'Lookahead' });
        expect(lookahead).toHaveAttribute('aria-valuenow', '2');
        fireEvent.keyDown(lookahead, { key: 'ArrowUp' });
        fireEvent.keyUp(lookahead, { key: 'ArrowUp' });
        await waitFor(() => {
            expect(lookahead).toHaveAttribute('aria-valuenow', '2.1');
            expect(getCrustState('crust-a').patch.lookahead).toBe(2.1);
            expect(getCrustState('crust-a').patch.release).toBe(5);
            expect(getCrustState('crust-a').patch.releaseAuto).toBe(false);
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

    it('routes Home and End on the Link transients knob to its ends', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        const link = screen.getByRole('slider', { name: 'Link transients' });
        expect(link).toHaveAttribute('aria-valuenow', '100');

        fireEvent.keyDown(link, { key: 'Home' });
        fireEvent.keyUp(link, { key: 'Home' });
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
        fireEvent.keyUp(link, { key: 'End' });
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

    it('updates input gain from the Push fader and refreshes the figure under its label', async () => {
        // Covers the Push fader's keyboard step and its panel store projection.
        render(<CrustPanel deviceId="crust-a" />);
        const gain = screen.getByRole('slider', { name: 'Push, input gain' });
        expect(gain).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(gain, { key: 'ArrowUp' });

        await waitFor(() => {
            expect(gain).toHaveAttribute('aria-valuenow', '0.1');
            expect(gain).toHaveAttribute('aria-valuetext', '+0.1 dB');
            expect(getCrustState('crust-a').patch).toMatchObject({ gain: 0.1, attackAuto: true, releaseAuto: true });
            expect(screen.getByText('+0.1 dB', { exact: true })).toBeVisible();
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

    it('selects oversampling Off and releases the 4× key in patch and project state', async () => {
        // Covers the Off selection and its project parameter encoding.
        render(<CrustPanel deviceId="crust-a" />);
        const fourTimes = choice('Oversampling', '4×');
        const off = choice('Oversampling', 'Off');
        expect(fourTimes).toHaveAttribute('aria-pressed', 'true');
        expect(getCrustState('crust-a').patch.satEnabled).toBe(false);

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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'truePeak',
                0,
                expect.any(Symbol)
            )
        );

        fireEvent.click(truePeak);
        await waitFor(() => {
            expect(truePeak).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch.truePeak).toBe(true);
        });
        await expectCrustParameter('crust-a', 'truePeak', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'truePeak',
                1,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'unityGain',
                1,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'deltaListen',
                1,
                expect.any(Symbol)
            )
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

    it('projects the Punchy style coupling and then the Dynamic algorithm', async () => {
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'style',
                1,
                expect.any(Symbol)
            )
        );

        selectView('Limiter');
        expect(choice('Limiter algorithm', 'Punchy')).toHaveAttribute('aria-pressed', 'true');
        const dynamic = screen.getByRole('button', { name: 'Dynamic' });
        fireEvent.click(dynamic);
        await waitFor(() => {
            expect(dynamic).toHaveAttribute('aria-pressed', 'true');
            expect(getCrustState('crust-a').patch).toMatchObject({ style: 'punchy', algorithm: 'dynamic' });
        });
        await expectCrustParameter('crust-a', 'algorithm', 2);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'algorithm',
                2,
                expect.any(Symbol)
            )
        );
        expect(projectParameter('crust-b', 'style')).toBeUndefined();
        expect(projectParameter('crust-b', 'algorithm')).toBeUndefined();
    });

    it('enables saturation and changes its transfer curve', async () => {
        render(<CrustPanel deviceId="crust-a" />);

        const saturation = screen.getByRole('button', { name: 'Saturation' });
        const tape = choice('Saturation type', 'Tape');
        expect(saturation).toHaveAttribute('aria-pressed', 'false');
        expect(tape).toHaveAttribute('aria-disabled', 'true');
        expect(choice('Saturation type', 'Soft')).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(saturation);
        await waitFor(() => {
            expect(saturation).toHaveAttribute('aria-pressed', 'true');
            expect(tape).not.toHaveAttribute('aria-disabled', 'true');
            expect(getCrustState('crust-a').patch.satEnabled).toBe(true);
        });
        await expectCrustParameter('crust-a', 'satEnabled', 1);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'satEnabled',
                1,
                expect.any(Symbol)
            )
        );

        fireEvent.click(tape);
        await waitFor(() => {
            expect(tape).toHaveAttribute('aria-pressed', 'true');
            expect(choice('Saturation type', 'Soft')).not.toHaveAttribute('aria-pressed', 'true');
            expect(
                screen.getByRole('img', { name: 'Saturation curve: Tape, leaving the signal unchanged' })
            ).toBeInTheDocument();
            expect(getCrustState('crust-a').patch).toMatchObject({ satEnabled: true, satAlgorithm: 'tape' });
        });
        await expectCrustParameter('crust-a', 'satAlgorithm', 2);
        await waitFor(() =>
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'satAlgorithm',
                2,
                expect.any(Symbol)
            )
        );

        expect(projectParameter('crust-b', 'satAlgorithm')).toBeUndefined();
        expect(getCrustState('crust-b').patch.deltaListen).toBe(false);
    });

    it('uses the real saturation Drive and Mix rotary keyboard controls', async () => {
        // Covers both saturation ArrowUp value changes using actual rotary widgets.
        render(<CrustPanel deviceId="crust-a" />);
        fireEvent.click(screen.getByRole('button', { name: 'Saturation' }));
        await waitFor(() => expect(getCrustState('crust-a').patch.satEnabled).toBe(true));

        const drive = screen.getByRole('slider', { name: 'Drive' });
        expect(drive).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(drive, { key: 'ArrowUp' });
        fireEvent.keyUp(drive, { key: 'ArrowUp' });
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

        const mix = screen.getByRole('slider', { name: 'Mix' });
        expect(mix).toHaveAttribute('aria-valuenow', '0');
        fireEvent.keyDown(mix, { key: 'ArrowUp' });
        fireEvent.keyUp(mix, { key: 'ArrowUp' });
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'multiBand',
                1,
                expect.any(Symbol)
            )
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'stereoMode',
                1,
                expect.any(Symbol)
            )
        );

        selectView('Limiter');
        const highPass = screen.getByRole('button', { name: 'High-pass' });
        const hpf = screen.getByRole('slider', { name: 'Frequency' });
        expect(highPass).toHaveAttribute('aria-pressed', 'false');
        expect(hpf).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(highPass);
        await waitFor(() => expect(highPass).toHaveAttribute('aria-pressed', 'true'));
        expect(hpf).not.toHaveAttribute('aria-disabled', 'true');
        expect(hpf).toHaveAttribute('aria-valuenow', '60');
        fireEvent.keyDown(hpf, { key: 'ArrowUp' });
        fireEvent.keyUp(hpf, { key: 'ArrowUp' });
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
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(
                'master',
                'crust-a',
                'dither',
                4,
                expect.any(Symbol)
            )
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
        // Covers Reset peak from held readings back to the displayed floor.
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
        const reset = screen.getByRole('button', { name: 'Reset peak' });
        const peakMeter = screen.getByRole('meter', { name: 'Processed peak' });
        const integrated = screen.getByText('Integrated').nextElementSibling;
        expect(reset).toBeEnabled();
        expect(integrated).toHaveTextContent('−9.0');
        expect(peakMeter).toHaveAttribute('aria-valuenow', '-10');
        const patch = getCrustState('crust-a').patch;
        audioEngine.updateDeviceParam.mockClear();

        fireEvent.click(reset);

        await waitFor(() => {
            expect(getCrustMeters('crust-a')).toEqual(INITIAL_METERS);
            expect(integrated).toHaveTextContent('—');
            expectNoReadouts();
            expect(peakMeter).toHaveAttribute('aria-valuetext', 'Below meter floor');
            expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
            expect(reset).toBeEnabled();
        });
        expect(getCrustState('crust-a').patch).toBe(patch);
        expect(getCrustMeters('crust-b')).toMatchObject({ outputDb: -6, lufsIntegrated: -15, truepeakMax: -2 });
        expect(audioEngine.updateDeviceParam).toHaveBeenCalledTimes(2);
        expect(audioEngine.updateDeviceParam).toHaveBeenNthCalledWith(1, 'master', 'crust-a', 'resetLoudness', 1);
        expect(audioEngine.updateDeviceParam).toHaveBeenNthCalledWith(2, 'master', 'crust-a', 'resetTruePeak', 1);
    });

    it('clears the true-peak hold and its amber, and pushes the reset to the eligible engine target', async () => {
        // Covers the held true-peak reading, its over-the-ceiling mark and the engine action behind Reset peak.
        updateCrustMeters('crust-a', { outputDb: -8, truepeakMax: -0.2, truepeakExceeded: true });
        updateCrustMeters('crust-b', { truepeakMax: -2, truepeakExceeded: true });
        render(<CrustPanel deviceId="crust-a" />);
        const reset = screen.getByRole('button', { name: 'Reset peak' });
        const reading = screen.getByText('−0.2 dBTP');
        expect(reading).toHaveAttribute('data-tone', 'past');
        expect(screen.getByText('over the ceiling')).not.toHaveAttribute('hidden');
        audioEngine.updateDeviceParam.mockClear();

        fireEvent.click(reset);

        await waitFor(() => {
            expect(getCrustMeters('crust-a')).toMatchObject({ truepeakMax: -100, truepeakExceeded: false });
            expect(reading).toHaveTextContent('—');
            expect(reading).toHaveAttribute('data-tone', 'plain');
            expect(screen.getByText('over the ceiling')).toHaveAttribute('hidden');
            expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith('master', 'crust-a', 'resetTruePeak', 1);
            expect(screen.getByRole('tab', { name: 'Limiter' })).toHaveAttribute('aria-selected', 'true');
        });
        expect(getCrustMeters('crust-b')).toMatchObject({ truepeakMax: -2, truepeakExceeded: true });
        expect(getCrustState('crust-a').patch).toMatchObject({ ceiling: -0.3, truePeak: true });
    });

    it('writes the ceiling once from its fader, as one undo step', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        const ceiling = screen.getByRole('slider', { name: 'Ceiling, output level' });
        expect(ceiling).toHaveAttribute('aria-valuetext', '−0.3 dBTP');

        fireEvent.keyDown(ceiling, { key: 'ArrowDown' });

        await expectCrustParameter('crust-a', 'ceiling', -0.4);
        expect(ceiling).toHaveAttribute('aria-valuetext', '−0.4 dBTP');
        expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(-0.4);
        expect(captureUndoHistory().past).toHaveLength(1);
        expect(projectParameter('crust-b', 'ceiling')).toBeUndefined();
    });

    it('puts a fader back and writes nothing when the engine refuses the change', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        const gain = screen.getByRole('slider', { name: 'Push, input gain' });
        audioEngine.updateDeviceParam.mockImplementationOnce(() => {
            throw new Error('Engine refused gain');
        });

        await act(async () => {
            fireEvent.keyDown(gain, { key: 'ArrowUp' });
        });

        expect(gain).toHaveAttribute('aria-valuenow', '0');
        expect(getCrustState('crust-a').patch.gain).toBe(0);
        expect(projectParameter('crust-a', 'gain')).toBeUndefined();
        expect(captureUndoHistory().past).toHaveLength(0);
    });

    it('keeps an edit still applying when another key arrives before it has landed', async () => {
        render(<CrustPanel deviceId="crust-a" />);
        const gain = screen.getByRole('slider', { name: 'Push, input gain' });

        fireEvent.keyDown(gain, { key: 'ArrowUp' });
        fireEvent.keyDown(gain, { key: 'ArrowUp' });

        await expectCrustParameter('crust-a', 'gain', 0.1);
        expect(gain).toHaveAttribute('aria-valuenow', '0.1');
        expect(captureUndoHistory().past).toHaveLength(1);
    });

    it('shows no readings and moves the wall on empty while the device is bypassed', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const clock = vi.spyOn(performance, 'now').mockReturnValue(1010);
        const panel = render(<CrustPanel deviceId="crust-a" />);
        const cap = () => panel.container.querySelector('[data-slot="wall-cap"]');
        const peakMeter = screen.getByRole('meter', { name: 'Processed peak' });
        act(() => updateCrustMeters('crust-a', { outputDb: -6, lra: 7.5 }));
        expect(screen.getByText('7.5 LU')).toBeInTheDocument();

        clock.mockReturnValue(1210);
        await act(() =>
            executeUserAppAction({ type: 'bypassDevice', payload: { deviceId: 'crust-a', bypassed: true } })
        );
        // The engine stops metering a bypassed device, so a slice that still changes is no reading.
        act(() => updateCrustMeters('crust-a', { outputDb: -3 }));

        expect(cap()).toHaveAttribute('d', 'M511 26v3');
        expect(peakMeter).toHaveAttribute('aria-valuetext', 'Below meter floor');
        expect(screen.queryByText('7.5 LU')).not.toBeInTheDocument();

        // With no meter tick at all, the passing time alone carries the last reading down.
        clock.mockReturnValue(1410);
        act(() => {
            vi.advanceTimersByTime(100);
        });
        expect(cap()).toHaveAttribute('d', 'M511 38v3');

        clock.mockReturnValue(1480);
        await act(() =>
            executeUserAppAction({ type: 'bypassDevice', payload: { deviceId: 'crust-a', bypassed: false } })
        );
        act(() => updateCrustMeters('crust-a', { outputDb: -9 }));

        expect(cap()).toHaveAttribute('d', 'M457 14v3M511 42v3');
        expect(peakMeter).toHaveAttribute('aria-valuetext', '−9.0 dBFS');
        clock.mockRestore();
    });

    it('shows no readings before the engine has metered the device', () => {
        render(<CrustPanel deviceId="crust-a" />);
        const peakMeter = screen.getByRole('meter', { name: 'Processed peak' });

        expectNoReadouts();
        expect(peakMeter).toHaveAttribute('aria-valuetext', 'Below meter floor');
        expect(peakMeter).toHaveAttribute('aria-valuenow', '-60');
    });

    it('shows no readings and moves the wall on empty once the device’s meters are gone', () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const clock = vi.spyOn(performance, 'now').mockReturnValue(1010);
        const panel = render(<CrustPanel deviceId="crust-a" />);
        const cap = () => panel.container.querySelector('[data-slot="wall-cap"]');
        const peakMeter = screen.getByRole('meter', { name: 'Processed peak' });
        act(() => updateCrustMeters('crust-a', { outputDb: -6, lra: 7.5, truepeakMax: -2 }));
        expect(screen.getByText('7.5 LU')).toBeInTheDocument();

        clock.mockReturnValue(1210);
        act(() => deleteCrustMeters('crust-a'));

        expectNoReadouts();
        expect(peakMeter).toHaveAttribute('aria-valuetext', 'Below meter floor');
        expect(cap()).toHaveAttribute('d', 'M511 26v3');

        clock.mockReturnValue(1410);
        act(() => {
            vi.advanceTimersByTime(100);
        });
        expect(cap()).toHaveAttribute('d', 'M511 38v3');
        clock.mockRestore();
    });

    it('keeps the wall’s history across a look at Routing', () => {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(1010);
        const panel = render(<CrustPanel deviceId="crust-a" />);
        act(() => updateCrustMeters('crust-a', { outputDb: -6 }));

        selectView('Routing');
        clock.mockReturnValue(1080);
        act(() => updateCrustMeters('crust-a', { outputDb: -12 }));
        selectView('Limiter');

        // The newest row, read while Routing was shown, lies over the one read before it.
        expect(panel.container.querySelector('[data-slot="wall-cap"]')).toHaveAttribute('d', 'M403 14v3M511 18v3');
        clock.mockRestore();
    });

    it('adds the push back to the wall’s rows while A=B takes it out of the output', async () => {
        const panel = render(<CrustPanel deviceId="crust-a" />);
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Push, input gain' }), { key: 'PageUp' });
        await expectCrustParameter('crust-a', 'gain', 1);
        fireEvent.click(screen.getByRole('button', { name: 'A=B' }));
        await waitFor(() => expect(getCrustState('crust-a').patch.unityGain).toBe(true));

        act(() => updateCrustMeters('crust-a', { outputDb: -7 }));

        // The row stands at -6 dB, a decibel past the -7 the engine measured.
        expect(panel.container.querySelector('[data-slot="wall-cap"]')).toHaveAttribute('d', 'M511 14v3');
    });
});
