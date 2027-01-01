import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, markerStore, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane, type AutomationStoreState } from '#/modules/Automation/stores';
import { setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import * as commandUseCases from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    captureProjectTransitionAuthority,
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { AutomationBottomPanel } from '../../AutomationBottomPanel';
import { TrackAutomationSection as AutomationTrackSection } from '../../AutomationView/TrackAutomationSection';
import { TrackAutomationSection } from '../TrackAutomationSection';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const TRACK_ID = 'guitar';
const DEVICE_ID = 'distortion-1';
const TARGET_ID = 'distortion-1:dist-drive';

function Inspector() {
    const state = useStore(trackStore, defaultTrackState);
    const track = state.tracks.find(({ id }) => id === TRACK_ID);
    if (!track) {
        throw new Error('Missing automation track');
    }
    return <TrackAutomationSection track={track} />;
}

function readRoot() {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] }; automation: AutomationStoreState }>('root');
    if (!root) {
        throw new Error('Missing project document');
    }
    return { root: Automerge.toJS(root), heads: Automerge.getHeads(root) };
}

describe('Inspector device automation target admission', () => {
    const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');

    beforeEach(async () => {
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            value: vi.fn(),
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Inspector device automation target admission');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        commandUseCases.registerProductionCommandHandlers(
            getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })
        );
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        commandUseCases.setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' }),
                    devices: [
                        {
                            id: DEVICE_ID,
                            name: 'Distortion',
                            type: 'builtin-distortion',
                            bypassed: false,
                            parameterValues: { 'dist-drive': 20 },
                        },
                    ],
                },
            ],
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        if (scrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView);
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        }
    });

    function queueDeviceDriveEdit() {
        const authority = captureProjectTransitionAuthority();
        const initial = readRoot();
        expect(initial.root.tracks.tracks[0]?.devices.map(({ id }) => id)).toEqual([DEVICE_ID]);
        expect(initial.root.automation.lanes).toEqual([]);
        expect(undoHistoryStore.value?.past).toEqual([]);

        const release = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        const realDispatch = commandUseCases.executeUserAppAction;
        const dispatch = vi
            .spyOn(commandUseCases, 'executeUserAppAction')
            .mockImplementationOnce(async (action, options) => {
                await release.promise;
                try {
                    await realDispatch(action, options);
                } finally {
                    finished.resolve();
                }
            });

        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Drive' }));
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                type: 'addAutomationLane',
                payload: expect.objectContaining({ trackId: TRACK_ID, parameterId: TARGET_ID }),
            }),
            expect.any(Object)
        );
        expect(readRoot().heads).toEqual(initial.heads);

        return {
            authority,
            async finish() {
                await act(async () => {
                    release.resolve();
                    await finished.promise;
                });
            },
        };
    }

    it('adds the queued Device Drive lane while the target is retained', async () => {
        const edit = queueDeviceDriveEdit();
        expect(edit.authority.isCurrent()).toBe(true);
        await edit.finish();

        const after = readRoot();
        expect(after.root.automation.lanes.map(({ parameterId }) => parameterId)).toEqual([TARGET_ID]);
        expect(automationStore.value).toEqual(after.root.automation);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            action: { type: 'addAutomationLane', payload: { parameterId: TARGET_ID } },
        });
        expect(screen.getByText('Distortion: Drive')).toBeVisible();
    });

    it('rejects the queued Device Drive lane after removing the target', async () => {
        const edit = queueDeviceDriveEdit();
        await act(() => commandUseCases.executeAppAction({ type: 'removeDevice', payload: { deviceId: DEVICE_ID } }));
        expect(readRoot().root.tracks.tracks[0]?.devices).toEqual([]);
        expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            action: { type: 'removeDevice', payload: { deviceId: DEVICE_ID } },
        });

        expect(edit.authority.isCurrent()).toBe(true);
        const before = readRoot();
        const historyBefore = structuredClone(undoHistoryStore.value);
        await edit.finish();

        const after = readRoot();
        expect.soft(after.root.automation.lanes.map(({ parameterId }) => parameterId)).toEqual([]);
        expect.soft(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toEqual([]);
        expect
            .soft(
                undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
            )
            .toEqual(['removeDevice']);
        expect.soft(undoHistoryStore.value).toEqual(historyBefore);
        expect.soft(after.heads).toEqual(before.heads);
        expect.soft(screen.queryByText('Distortion: Drive')).not.toBeInTheDocument();
        expect.soft(screen.queryByRole('alert')).toHaveTextContent('Could not add Distortion: Drive');
    });

    it('refuses Proof Lookahead automation while admitting Output Gain and discloses retained points', async () => {
        const reason =
            'Changing Proof Lookahead changes its processing latency, and Sourdaw cannot align this automation yet.';
        const retainedLane: AutomationLane = {
            id: 'legacy-proof-lim_lookahead',
            trackId: TRACK_ID,
            parameterId: 'proof-1:lim_lookahead',
            parameterName: 'Lookahead',
            points: [{ id: 'point-1', beat: 1, value: 2, curve: 'step', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0.5,
            maxValue: 10,
        };
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'audio' }),
                    devices: [
                        {
                            id: 'proof-1',
                            name: 'Proof',
                            type: 'proof',
                            bypassed: false,
                            parameterValues: { lim_lookahead: 2, output_gain: 0 },
                        },
                    ],
                },
            ],
        });
        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: 'proof-1:lim_lookahead',
                    parameterName: 'Lookahead',
                    laneId: 'refused',
                },
            })
        ).rejects.toThrow(reason);
        expect(automationStore.value?.lanes.some(({ id }) => id === 'refused')).toBe(false);
        automationStore.set({ lanes: [retainedLane] });
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        const refused = screen.getByRole('menuitem', { name: new RegExp(`Lookahead.*Unavailable: ${reason}`) });
        expect(refused).toBeDisabled();
        expect(within(refused).getByText(`Unavailable: ${reason}`)).toHaveClass('text-text-secondary!');
        expect(document.getElementById('automation-unavailable-legacy-proof-lim_lookahead')).toHaveTextContent(reason);
        await commandUseCases.executeAppAction({
            type: 'addAutomationLane',
            payload: {
                trackId: TRACK_ID,
                parameterId: 'proof-1:output_gain',
                parameterName: 'Output Gain',
                laneId: 'allowed',
            },
        });
        expect(automationStore.value?.lanes).toContainEqual(retainedLane);
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toContain('proof-1:output_gain');
    });

    it('refuses Crust Lookahead automation while admitting Gain and discloses retained points', async () => {
        const reason =
            'Changing Crust Lookahead changes its processing latency, and Sourdaw cannot align this automation yet.';
        const retainedLane: AutomationLane = {
            id: 'legacy-crust-lookahead',
            trackId: TRACK_ID,
            parameterId: 'crust-1:lookahead',
            parameterName: 'Lookahead',
            points: [{ id: 'point-1', beat: 1, value: 2, curve: 'step', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 10,
        };
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'audio' }),
                    devices: [
                        {
                            id: 'crust-1',
                            name: 'Crust',
                            type: 'crust',
                            bypassed: false,
                            parameterValues: { lookahead: 2, gain: 0 },
                        },
                    ],
                },
            ],
        });
        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: 'crust-1:lookahead',
                    parameterName: 'Lookahead',
                    laneId: 'refused',
                },
            })
        ).rejects.toThrow(reason);
        expect(automationStore.value?.lanes.some(({ id }) => id === 'refused')).toBe(false);
        automationStore.set({ lanes: [retainedLane] });
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        expect(screen.getByRole('menuitem', { name: new RegExp(`Lookahead.*Unavailable: ${reason}`) })).toBeDisabled();
        expect(document.getElementById('automation-unavailable-legacy-crust-lookahead')).toHaveTextContent(reason);
        await commandUseCases.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'crust-1:gain', parameterName: 'Gain', laneId: 'allowed' },
        });
        expect(automationStore.value?.lanes).toContainEqual(retainedLane);
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toContain('crust-1:gain');
    });

    it('refuses Gluten Lookahead automation while admitting Makeup', async () => {
        const reason =
            'Changing Gluten Lookahead changes its processing latency, and Sourdaw cannot align this automation yet.';
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'audio' }),
                    devices: [
                        {
                            id: 'gluten-1',
                            name: 'Gluten',
                            type: 'gluten',
                            bypassed: false,
                            parameterValues: { lookahead: 0, makeup: 0 },
                        },
                    ],
                },
            ],
        });
        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: 'gluten-1:lookahead',
                    parameterName: 'Lookahead',
                    laneId: 'refused',
                },
            })
        ).rejects.toThrow(reason);
        await commandUseCases.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'gluten-1:makeup', parameterName: 'Makeup', laneId: 'allowed' },
        });
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toEqual(['gluten-1:makeup']);
    });

    it('refuses Crust True Peak while retaining saved points and admitting Gain', async () => {
        const reason =
            'Changing Crust True Peak can change its processing latency, and Sourdaw cannot align this automation yet.';
        const retainedLane: AutomationLane = {
            id: 'legacy-crust',
            trackId: TRACK_ID,
            parameterId: 'crust-1:truePeak',
            parameterName: 'True Peak',
            points: [{ id: 'old-point', beat: 1, value: 1, curve: 'step', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'audio' }),
                    devices: [
                        {
                            id: 'crust-1',
                            name: 'Crust',
                            type: 'crust',
                            bypassed: false,
                            parameterValues: { truePeak: 1, gain: 0 },
                        },
                    ],
                },
            ],
        });
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        expect(screen.getByRole('menuitem', { name: new RegExp(`True Peak.*Unavailable: ${reason}`) })).toBeDisabled();
        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: 'crust-1:truePeak',
                    parameterName: 'True Peak',
                    laneId: 'refused',
                },
            })
        ).rejects.toThrow(reason);
        automationStore.set({ lanes: [retainedLane] });
        await commandUseCases.executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId: TRACK_ID, parameterId: 'crust-1:gain', parameterName: 'Gain', laneId: 'allowed-gain' },
        });
        expect(automationStore.value?.lanes[0]).toEqual(retainedLane);
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toContain('crust-1:gain');
    });

    it('refuses Bacteria latency controls and preserves an existing lane while admitting slope', async () => {
        const reason =
            'Changing Bacteria crossover mode or band count can change its processing latency, and Sourdaw cannot align this automation yet.';
        const retainedLane: AutomationLane = {
            id: 'legacy-bacteria',
            trackId: TRACK_ID,
            parameterId: 'bacteria-1:bandCount',
            parameterName: 'Bands',
            points: [{ id: 'old-point', beat: 1, value: 2, curve: 'step', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 1,
            maxValue: 6,
        };
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'audio' }),
                    devices: [
                        {
                            id: 'bacteria-1',
                            name: 'Bacteria',
                            type: 'bacteria',
                            bypassed: false,
                            parameterValues: { bandCount: 2, crossoverMode: 0, crossoverSlope: 1 },
                        },
                    ],
                },
            ],
        });
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        expect(screen.getByRole('menuitem', { name: new RegExp(`Bands.*Unavailable: ${reason}`) })).toBeDisabled();
        expect(screen.getByRole('menuitem', { name: new RegExp(`XOver Mode.*Unavailable: ${reason}`) })).toBeDisabled();
        const routingReason =
            'Changing Bacteria routing can change its processing latency, and Sourdaw cannot align this automation yet.';
        expect(
            screen.getByRole('menuitem', { name: new RegExp(`Routing.*Unavailable: ${routingReason}`) })
        ).toBeDisabled();
        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: 'bacteria-1:globalRouting',
                    parameterName: 'Routing',
                    laneId: 'refused-routing',
                },
            })
        ).rejects.toThrow(routingReason);
        for (const parameterId of ['bandCount', 'crossoverMode']) {
            await expect(
                commandUseCases.executeAppAction({
                    type: 'addAutomationLane',
                    payload: {
                        trackId: TRACK_ID,
                        parameterId: `bacteria-1:${parameterId}`,
                        parameterName: parameterId,
                        laneId: `refused-${parameterId}`,
                    },
                })
            ).rejects.toThrow(reason);
        }
        automationStore.set({ lanes: [retainedLane] });
        expect(automationStore.value?.lanes).toEqual([retainedLane]);
        await commandUseCases.executeAppAction({
            type: 'addAutomationLane',
            payload: {
                trackId: TRACK_ID,
                parameterId: 'bacteria-1:crossoverSlope',
                parameterName: 'Slope',
                laneId: 'allowed-slope',
            },
        });
        expect(automationStore.value?.lanes[0]).toEqual(retainedLane);
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toContain(
            'bacteria-1:crossoverSlope'
        );
    });

    it.each(['panel', 'track section'] as const)(
        'explains unavailable Grinder controls in the automation %s',
        (surface) => {
            const devices = [
                { id: 'grinder-1', name: 'First Grinder', type: 'grinder', bypassed: false, parameterValues: {} },
                { id: 'grinder-2', name: 'Second Grinder', type: 'grinder', bypassed: false, parameterValues: {} },
            ];
            setTrackStoreState({
                ...defaultTrackState,
                selectedTrackId: TRACK_ID,
                tracks: [{ ...createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' }), devices }],
            });
            automationStore.set({ lanes: [] });

            if (surface === 'panel') {
                render(<AutomationBottomPanel />);
            } else {
                render(
                    <AutomationTrackSection
                        trackId={TRACK_ID}
                        trackName="Guitar"
                        trackColor="#ff0000"
                        automationMode="read"
                        devices={devices}
                        pixelsPerBeat={12}
                        scrollX={0}
                        containerWidth={800}
                    />
                );
            }
            if (surface === 'panel') {
                const emptyState = screen
                    .getByText('No automation lanes yet')
                    .closest<HTMLElement>('.daw-empty-state-surface');
                if (!emptyState) {
                    throw new Error('Missing automation empty state');
                }
                fireEvent.click(within(emptyState).getByRole('button', { name: 'Add Lane' }));
            } else {
                fireEvent.click(screen.getByRole('button', { name: 'Add Lane' }));
            }

            const channelReason =
                'Changing Grinder Channel can change preamp oversampling depth and processing latency. Sourdaw cannot align this automation yet.';
            const engineReason =
                'Changing Grinder Engine Mode can bypass circuit stages and change processing latency. Sourdaw cannot align this automation yet.';
            for (const name of ['First Grinder', 'Second Grinder']) {
                expect(
                    screen.getByRole('button', { name: `${name} → Channel Unavailable: ${channelReason}` })
                ).toBeDisabled();
                expect(
                    screen.getByRole('button', { name: `${name} → Engine Mode Unavailable: ${engineReason}` })
                ).toBeDisabled();
                expect(screen.getByRole('button', { name: `${name} → Gain` })).toBeEnabled();
            }
        }
    );

    it('discloses unsupported Grinder lanes, retains clip points, and leaves manual writes and safe lanes available', async () => {
        const reason =
            'Changing Grinder Channel can change preamp oversampling depth and processing latency. Sourdaw cannot align this automation yet.';
        const engineReason =
            'Changing Grinder Engine Mode can bypass circuit stages and change processing latency. Sourdaw cannot align this automation yet.';
        const targetId = 'grinder-1:channel';
        const retainedLane: AutomationLane = {
            id: 'legacy-grinder-channel',
            trackId: TRACK_ID,
            clipId: 'clip-1',
            parameterId: targetId,
            parameterName: 'Channel',
            points: [{ id: 'point-1', beat: 1, value: 2, curve: 'step' as const, tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 2,
        };
        const retainedTrackLane: AutomationLane = {
            id: 'legacy-grinder-engine-mode',
            trackId: TRACK_ID,
            parameterId: 'grinder-1:engineMode',
            parameterName: 'Engine Mode',
            points: [{ id: 'point-2', beat: 2, value: 1, curve: 'step', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 2,
        };
        const grinder = {
            id: 'grinder-1',
            name: 'Grinder',
            type: 'grinder',
            bypassed: false,
            parameterValues: { channel: 1, engineMode: 0, gain: 5 },
        };
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' }),
                    devices: [grinder],
                },
            ],
        });
        automationStore.set({ lanes: [retainedLane, retainedTrackLane] });

        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));

        expect(screen.getByRole('menuitem', { name: new RegExp(`Channel.*Unavailable: ${reason}`) })).toBeDisabled();
        expect(
            screen.getByRole('menuitem', { name: new RegExp(`Engine Mode.*Unavailable: ${engineReason}`) })
        ).toBeDisabled();
        expect(screen.getByText(new RegExp(`Clip automation · Channel is unavailable: ${reason}`))).toBeVisible();
        expect(
            screen.getByText('Engine Mode', {
                selector: 'span[aria-describedby="automation-unavailable-legacy-grinder-engine-mode"]',
            })
        ).toBeVisible();
        expect(document.getElementById('automation-unavailable-legacy-grinder-engine-mode')).toHaveTextContent(
            engineReason
        );

        await expect(
            commandUseCases.executeAppAction({
                type: 'addAutomationLane',
                payload: { trackId: TRACK_ID, parameterId: targetId, parameterName: 'Channel', laneId: 'refused' },
            })
        ).rejects.toThrow(reason);
        expect(automationStore.value?.lanes).toEqual([retainedLane, retainedTrackLane]);
        expect(undoHistoryStore.value?.past).toEqual([]);
        const batchResult = await commandUseCases.executeAppActionBatch([
            {
                type: 'addAutomationLane',
                payload: {
                    trackId: TRACK_ID,
                    parameterId: targetId,
                    parameterName: 'Channel',
                    laneId: 'batch-refused',
                },
            },
        ]);
        expect(batchResult).toMatchObject({
            status: 'conflicted',
            reason: expect.stringContaining(reason),
            actions: [],
        });
        expect(automationStore.value?.lanes).toEqual([retainedLane, retainedTrackLane]);

        const [, grinderGainOption] = screen.getAllByRole('menuitem', { name: 'Gain' });
        expect(grinderGainOption).toBeDefined();
        if (!grinderGainOption) {
            throw new Error('Missing Grinder Gain automation option');
        }
        fireEvent.click(grinderGainOption);
        expect(await screen.findByText('Grinder: Gain')).toBeVisible();
        expect(automationStore.value?.lanes.map(({ parameterId }) => parameterId)).toEqual([
            'grinder-1:channel',
            'grinder-1:engineMode',
            'grinder-1:gain',
        ]);
        await act(() =>
            commandUseCases.executeAppAction({
                type: 'setDeviceParameter',
                payload: {
                    deviceId: grinder.id,
                    paramId: 'channel',
                    value: 2,
                    expectedTrackId: TRACK_ID,
                    expectedDeviceType: 'grinder',
                    expectedDeviceIds: [grinder.id],
                    expectedValuePresent: true,
                    expectedValue: 1,
                    expectedTrackFrozen: undefined,
                },
            })
        );
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.channel).toBe(2);
        expect(automationStore.value?.lanes.slice(0, 2)).toEqual([retainedLane, retainedTrackLane]);
    });
});
