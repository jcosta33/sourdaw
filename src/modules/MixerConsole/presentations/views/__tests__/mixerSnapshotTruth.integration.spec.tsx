import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { TooltipProvider } from '#/components/ui/tooltip';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import * as stores from '#/modules/Arrangement/stores';
import * as arrangement from '#/modules/Arrangement/useCases';
import {
    getSharedAdjustmentLayerApplier,
    readAudioEngine,
    scheduleAdjustmentLayers,
} from '#/modules/AudioEngine/useCases';
import * as history from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import * as crdt from '#/modules/CrdtDocument/useCases';

import { MixerDockActions } from '../MixerDockActions';
import { MixerPanel } from '../MixerPanel';

const runtime = { arrangement, stores, crdt, command, history };

function tracks() {
    const state = runtime.stores.trackStore.value;
    if (!state) {
        throw new Error('Expected a live mixer track aggregate');
    }
    return state.tracks;
}

function mix() {
    return tracks().map(({ id, gain, pan, muted, soloed }) => ({ id, gain, pan, muted, soloed }));
}

function expectAuthority() {
    act(() => {
        flushAutomergeStorageWrites();
    });
    expect(runtime.crdt.getCrdtDoc('root')?.tracks).toEqual(structuredClone({ tracks: tracks() }));
}

function expectOtherContent() {
    const target = tracks().find((track) => track.id === 'snapshot-a');
    expect(target?.clips).toEqual([
        expect.objectContaining({ id: 'later-clip', name: 'Later content edit', startBeat: 2, endBeat: 5 }),
    ]);
    expect(target?.devices).toEqual([]);
    expect(tracks().find((track) => track.id === 'unmatched')).toMatchObject({
        name: 'Unmatched',
        gain: 0.6,
        pan: 15,
        muted: false,
        soloed: false,
    });
}

describe('mounted mixer snapshot project truth and history', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        registerProjectSlotProjections();
        registerDeviceEnginePorts();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        runtime.crdt.resetCrdtProjectAuthority('Mixer snapshot integration');
        runtime.crdt.registerCrdtStorageRuntime();
        runtime.history.clearHandlerRegistry();
        runtime.history.registerHandlerMap(runtime.arrangement.getArrangementHandlers());
        runtime.command.clearUndoHistory();
        runtime.command.resetActionReplayAuthority();
        runtime.arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
        const first = runtime.arrangement.createTrack({
            id: 'snapshot-a',
            name: 'First',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        const second = runtime.arrangement.createTrack({
            id: 'snapshot-b',
            name: 'Second',
            kind: 'midi',
            withoutDefaultDevice: true,
        });
        runtime.arrangement.restoreTrackSnapshot({
            tracks: [
                { ...first, gain: 0.25, pan: -30, muted: false, soloed: true },
                { ...second, gain: 0.75, pan: 45, muted: true, soloed: false },
            ],
            selectedTrackId: first.id,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        runtime.command.clearUndoHistory();
        runtime.command.resetActionReplayAuthority();
        runtime.history.clearHandlerRegistry();
        runtime.arrangement.restoreTrackSnapshot({ tracks: [], selectedTrackId: null });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        runtime.crdt.removeCrdtDoc('root');
    });

    it('recalls saved mix through transactional Undo and Redo while retaining unmatched tracks and later clip edits', async () => {
        render(
            <TooltipProvider>
                <MixerDockActions />
                <MixerPanel />
            </TooltipProvider>
        );
        const openMenu = (): void => {
            fireEvent.pointerDown(screen.getByRole('button', { name: 'Mixer options' }), { pointerId: 1 });
        };
        const saved = mix();
        openMenu();
        await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Save Snapshot' })));
        expect(runtime.arrangement.getMixerSnapshots()).toHaveLength(1);

        await act(async () => {
            const unmatched = runtime.arrangement.createTrack({
                id: 'unmatched',
                name: 'Unmatched',
                kind: 'midi',
                withoutDefaultDevice: true,
            });
            runtime.arrangement.restoreTrackSnapshot({
                tracks: [
                    { ...tracks()[0]!, gain: 0.8, pan: 70, muted: true, soloed: false },
                    { ...tracks()[1]!, gain: 0.1, pan: -20, muted: false, soloed: true },
                    { ...unmatched, gain: 0.6, pan: 15 },
                ],
                selectedTrackId: 'snapshot-a',
            });
            await runtime.command.executeAppAction({
                type: 'addClip',
                payload: {
                    id: 'later-clip',
                    trackId: 'snapshot-a',
                    name: 'Before later edit',
                    type: 'midi',
                    startBeat: 2,
                    endBeat: 5,
                },
            });
            runtime.command.clearUndoHistory();
        });
        const beforeRecall = mix();
        const liveGain = vi.spyOn(readAudioEngine(), 'setTrackGain');
        const livePan = vi.spyOn(readAudioEngine(), 'setTrackPan');
        const liveMute = vi.spyOn(readAudioEngine(), 'setTrackMute');
        const liveSoloGate = vi.spyOn(readAudioEngine(), 'setTrackSoloGate');
        expectAuthority();
        openMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Recall Snapshot' }));
        await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Snapshot 1' })));
        expect(screen.queryByRole('menuitem', { name: 'Snapshot 1' })).not.toBeInTheDocument();
        expect(mix()).toEqual([...saved, beforeRecall[2]]);
        expect(liveGain).toHaveBeenCalledWith('snapshot-a', 0.25);
        expect(livePan).toHaveBeenCalledWith('snapshot-a', -30);
        expect(liveMute).toHaveBeenCalledWith('snapshot-b', true);
        expect(liveSoloGate).toHaveBeenCalledWith('unmatched', true);
        expect(runtime.history.undoHistoryStore.value?.past).toEqual([
            expect.objectContaining({ kind: 'action', label: 'Recall mixer snapshot' }),
        ]);
        expectAuthority();
        expect(
            within(screen.getByRole('row', { name: 'First channel' })).getByRole('slider', { name: 'First gain' })
        ).toHaveAttribute('aria-valuenow', '0.25');

        await act(async () => {
            await runtime.command.executeAppAction(
                { type: 'renameClip', payload: { clipId: 'later-clip', name: 'Later content edit' } },
                { skipUndo: true }
            );
        });
        expectOtherContent();

        await act(async () => {
            expect((await runtime.command.undo()).headConsumed).toBe(true);
        });
        expect(mix()).toEqual(beforeRecall);
        expect(liveGain).toHaveBeenLastCalledWith('snapshot-b', 0.1);
        expect(livePan).toHaveBeenLastCalledWith('snapshot-b', -20);
        expect(liveMute).toHaveBeenCalledWith('snapshot-b', false);
        expect(liveSoloGate).toHaveBeenCalledWith('snapshot-b', false);
        expect(runtime.history.undoHistoryStore.value?.past).toHaveLength(0);
        expect(runtime.history.undoHistoryStore.value?.future).toHaveLength(1);
        expectOtherContent();
        expectAuthority();
        expect(
            within(screen.getByRole('row', { name: 'First channel' })).getByRole('slider', { name: 'First gain' })
        ).toHaveAttribute('aria-valuenow', '0.8');

        await act(async () => {
            const [snapshot] = runtime.arrangement.getMixerSnapshots();
            expect(snapshot).toBeDefined();
            await runtime.command.executeAppAction({
                type: 'editMixerSnapshot',
                payload: { kind: 'delete', snapshotId: snapshot!.id },
            });
            expect(runtime.arrangement.getMixerSnapshots()).toEqual([]);
            await runtime.command.redo();
        });
        expect(mix()).toEqual([...saved, beforeRecall[2]]);
        expect(liveGain).toHaveBeenLastCalledWith('snapshot-b', 0.75);
        expect(livePan).toHaveBeenLastCalledWith('snapshot-b', 45);
        expect(liveMute).toHaveBeenLastCalledWith('unmatched', true);
        expect(liveSoloGate).toHaveBeenLastCalledWith('unmatched', true);
        expect(runtime.history.undoHistoryStore.value?.past).toHaveLength(1);
        expect(runtime.history.undoHistoryStore.value?.future).toHaveLength(0);
        expectOtherContent();
        expectAuthority();
        expect(
            within(screen.getByRole('row', { name: 'First channel' })).getByRole('slider', { name: 'First gain' })
        ).toHaveAttribute('aria-valuenow', '0.25');
    });

    it.each([
        { soloMode: 'sip', beforeRecallSoloed: true, recalledGain: 0.125 },
        { soloMode: 'pfl', beforeRecallSoloed: false, recalledGain: 1 },
    ] as const)(
        'projects active layers and solo gain after recall, undo, and redo ($soloMode)',
        async ({ soloMode, beforeRecallSoloed, recalledGain }) => {
            render(
                <TooltipProvider>
                    <MixerDockActions />
                    <MixerPanel />
                </TooltipProvider>
            );
            const openMenu = (): void => {
                fireEvent.pointerDown(screen.getByRole('button', { name: 'Mixer options' }), { pointerId: 1 });
            };
            const rootIdentity = runtime.crdt.captureProjectRootIdentity();
            expect(runtime.stores.soloModeStore.value?.soloMode).toBe('sip');

            const savedMix = mix();
            openMenu();
            await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Save Snapshot' })));
            const [snapshot] = runtime.arrangement.getMixerSnapshots();
            if (!snapshot) {
                throw new Error('Expected the mounted Mixer to save a snapshot');
            }
            expect(snapshot.channels).toEqual(savedMix.map(({ id, ...fields }) => ({ trackId: id, ...fields })));

            await act(async () => {
                runtime.arrangement.restoreTrackSnapshot({
                    tracks: tracks().map((track) => {
                        if (track.id !== 'snapshot-a') {
                            return track;
                        }
                        return { ...track, gain: 0.75, pan: 10, soloed: beforeRecallSoloed };
                    }),
                    selectedTrackId: 'snapshot-a',
                });
                runtime.arrangement.restoreAdjustmentLayerSnapshot({
                    layers: [
                        {
                            id: 'snapshot-volume',
                            name: 'Half gain',
                            effectType: 'volume',
                            parameters: [{ name: 'Gain', value: 20 * Math.log10(0.5), min: -24, max: 24, unit: 'dB' }],
                            affectedTrackIds: ['snapshot-a'],
                            insertionIndex: 0,
                            regions: [],
                            enabled: true,
                            mix: 1,
                            color: '#8844cc',
                        },
                        {
                            id: 'snapshot-pan',
                            name: 'Pan right',
                            effectType: 'pan',
                            parameters: [{ name: 'Pan', value: 20, min: -100, max: 100, unit: '%' }],
                            affectedTrackIds: ['snapshot-a'],
                            insertionIndex: 1,
                            regions: [],
                            enabled: true,
                            mix: 1,
                            color: '#4488cc',
                        },
                    ],
                });
                flushAutomergeStorageWrites();
            });
            const beforeRecall = mix();

            const engine = readAudioEngine();
            const liveGain = vi.spyOn(engine, 'setTrackGain');
            const livePan = vi.spyOn(engine, 'setTrackPan');
            const applier = getSharedAdjustmentLayerApplier();

            function observeLiveControls() {
                const gain = liveGain.mock.calls.findLast(([trackId]) => trackId === 'snapshot-a')?.[1];
                const pan = livePan.mock.calls.findLast(([trackId]) => trackId === 'snapshot-a')?.[1];
                liveGain.mockClear();
                livePan.mockClear();
                return { gain, pan };
            }

            try {
                const layers = scheduleAdjustmentLayers(1);
                expect(layers.map(({ layerId }) => layerId)).toEqual(['snapshot-volume', 'snapshot-pan']);
                expect(observeLiveControls()).toEqual({ gain: 0.375, pan: 20 });
                runtime.arrangement.setSoloMode(soloMode);

                openMenu();
                fireEvent.click(screen.getByRole('menuitem', { name: 'Recall Snapshot' }));
                await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Snapshot 1' })));
                const recall = observeLiveControls();
                expect(mix()).toEqual(savedMix);
                expectAuthority();

                await act(async () => {
                    expect((await runtime.command.undo()).headConsumed).toBe(true);
                });
                const undo = observeLiveControls();
                expect(mix()).toEqual(beforeRecall);
                expectAuthority();

                await act(async () => {
                    await runtime.command.redo();
                });
                const redo = observeLiveControls();
                expect(mix()).toEqual(savedMix);
                expectAuthority();
                expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootIdentity);
                expect(runtime.arrangement.getMixerSnapshots()).toEqual([snapshot]);
                expect(runtime.crdt.getCrdtDoc('root')?.mixerSnapshots).toMatchObject({
                    snapshots: { [JSON.stringify(snapshot.id)]: { value: snapshot } },
                });

                expect({ recall, undo, redo }).toEqual({
                    recall: { gain: recalledGain, pan: -20 },
                    undo: { gain: 0.375, pan: 20 },
                    redo: { gain: recalledGain, pan: -20 },
                });
            } finally {
                applier.reset();
                runtime.arrangement.restoreAdjustmentLayerSnapshot(undefined);
                runtime.arrangement.setSoloMode('sip');
                runtime.arrangement.applySoloLogic({ applyActions: false, resetSavedGains: true });
            }
        }
    );
});
