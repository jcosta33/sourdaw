import { getObjectId } from '@automerge/automerge';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import {
    getAutomationValueAtBeat,
    insertAutomationLanePoints,
    restoreAutomationSnapshot,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

import { readWalkProjectId } from './editUndoWalkBoot';
import {
    gainLane,
    rawGainLane,
    recordFader,
    resetHistory,
    setCursorBeat,
    setupGainWritePassFixture,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

describe('Gain Write recording authority across lane and manual-edit boundaries', () => {
    beforeEach(setupGainWritePassFixture);
    afterEach(teardownGainWritePassFixture);

    it.each([
        { disposition: 'recreated', sampleCount: 2, initialMode: 'write' },
        { disposition: 'absent', sampleCount: 2, initialMode: 'write' },
        { disposition: 'recreated', sampleCount: 1, initialMode: 'write' },
        { disposition: 'recreated', sampleCount: 2, initialMode: 'latch' },
    ])(
        'holds $sampleCount Write samples from initial $initialMode when its lane is $disposition and the track changes to Read',
        async ({ disposition, sampleCount, initialMode }) => {
            const originalObjectId = getObjectId(rawGainLane());
            expect(originalObjectId).toEqual(expect.any(String));
            if (initialMode === 'latch') {
                await act(async () => {
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'latch' },
                    });
                });
            }
            const sampleModes: Array<string | undefined> = [];
            let replacement: ReturnType<typeof gainLane> | undefined;
            let replacementObjectId: ReturnType<typeof getObjectId> | undefined;
            let samples: Array<[number, number]> = [
                [2, 0.4],
                [6, 0.7],
            ];
            if (sampleCount === 1) {
                samples = [[2, 0.7]];
            }
            await recordFader(
                0.7,
                samples,
                async () => {
                    await executeAppAction({
                        type: 'removeAutomationLane',
                        payload: { laneId: 'gain-ride', expectedPoints: structuredClone(gainLane().points) },
                    });
                    if (disposition === 'recreated') {
                        await executeAppAction({
                            type: 'addAutomationLane',
                            payload: {
                                trackId: 'track',
                                parameterId: 'gain',
                                parameterName: 'Gain',
                                laneId: 'gain-ride',
                            },
                        });
                    }
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'read' },
                    });
                    replacement = structuredClone(automationStore.value?.lanes.find((lane) => lane.id === 'gain-ride'));
                    const raw = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                    const lane = raw?.automation.lanes.find((candidate) => candidate.id === 'gain-ride');
                    if (lane) {
                        replacementObjectId = getObjectId(lane);
                    }
                    resetHistory();
                    vi.mocked(notifyUser).mockClear();
                },
                async (index) => {
                    if (index !== 0 || initialMode !== 'latch') {
                        return;
                    }
                    sampleModes.push(trackStore.value?.tracks.find((track) => track.id === 'track')?.automationMode);
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'write' },
                    });
                    sampleModes.push(trackStore.value?.tracks.find((track) => track.id === 'track')?.automationMode);
                }
            );
            expect(sampleModes).toEqual(initialMode === 'latch' ? ['latch', 'write'] : []);
            expect(Boolean(replacement)).toBe(disposition === 'recreated');
            expect(replacementObjectId).not.toBe(originalObjectId);
            expect(trackStore.value?.tracks.find((track) => track.id === 'track')?.automationMode).toBe('read');
            expect(transportStore.value?.isPlaying).toBe(false);
            expect(automationStore.value?.lanes.find((lane) => lane.id === 'gain-ride')).toEqual(replacement);
            const stopped = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            expect(stopped?.automation.lanes.find((lane) => lane.id === 'gain-ride')).toEqual(replacement);
            expect(undoStore.value?.past).toHaveLength(0);
            await act(async () => {
                await stopPlayback();
            });
            expect(automationStore.value?.lanes.find((lane) => lane.id === 'gain-ride')).toEqual(replacement);
            const retried = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            expect(retried?.automation.lanes.find((lane) => lane.id === 'gain-ride')).toEqual(replacement);
            expect(undoStore.value?.past).toHaveLength(0);
            expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/held.*session/), 'error');
        }
    );

    it('keeps old Write samples held when a recreated lane receives a real Touch gesture before Stop', async () => {
        const originalObjectId = getObjectId(rawGainLane());
        let replacement: ReturnType<typeof gainLane> | undefined;
        let rawReplacement: ReturnType<typeof gainLane> | undefined;
        let beforeStop: ReturnType<typeof gainLane> | undefined;
        let rawBeforeStop: ReturnType<typeof gainLane> | undefined;
        let beforeStopNotices: Array<Parameters<typeof notifyUser>> = [];
        await recordFader(
            0.7,
            [
                [2, 0.4],
                [6, 0.7],
            ],
            async () => {
                await act(async () => {
                    await executeAppAction({
                        type: 'removeAutomationLane',
                        payload: { laneId: 'gain-ride', expectedPoints: structuredClone(gainLane().points) },
                    });
                    await executeAppAction({
                        type: 'addAutomationLane',
                        payload: {
                            trackId: 'track',
                            parameterId: 'gain',
                            parameterName: 'Gain',
                            laneId: 'gain-ride',
                        },
                    });
                    for (const beat of [0, 12]) {
                        await insertAutomationLanePoints(gainLane(), {
                            kind: 'point',
                            point: { beat, value: 0.2, curve: 'linear', tension: 0 },
                        });
                    }
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'touch' },
                    });
                });
                replacement = structuredClone(gainLane());
                rawReplacement = structuredClone(rawGainLane());
                resetHistory();
                vi.mocked(notifyUser).mockClear();
                const fader = screen.getByRole('slider', { name: 'Gain Comp gain' });
                const cap = fader.querySelector('[data-role="fader-cap"]');
                if (!cap) {
                    throw new Error('Expected the real Touch fader cap.');
                }
                const startPosition = faderValueToPosition(0.7, 0, FADER_MAX_GAIN, 'gain');
                const touchSamples: Array<[number, number]> = [
                    [9, 0.9],
                    [10, 0.6],
                ];
                await act(async () => {
                    fireEvent.pointerDown(cap, { button: 0, pointerId: 3, clientY: 50 });
                    for (const [beat, value] of touchSamples) {
                        setCursorBeat(beat);
                        const position = faderValueToPosition(value, 0, FADER_MAX_GAIN, 'gain');
                        fireEvent.pointerMove(fader, { pointerId: 3, clientY: 50 + (startPosition - position) * 100 });
                    }
                    fireEvent.pointerUp(fader, { button: 0, pointerId: 3 });
                });
                await vi.waitFor(() =>
                    expect(trackStore.value?.tracks.find((track) => track.id === 'track')?.gain).toBeCloseTo(0.6, 8)
                );
                flushAutomergeStorageWrites();
                beforeStop = structuredClone(gainLane());
                rawBeforeStop = structuredClone(rawGainLane());
                beforeStopNotices = vi.mocked(notifyUser).mock.calls.slice();
            }
        );
        expect(getObjectId(rawGainLane())).not.toBe(originalObjectId);
        expect(replacement?.points.map(({ beat, value }) => [beat, value])).toEqual([
            [0, 0.2],
            [12, 0.2],
        ]);
        expect(rawReplacement).toEqual(replacement);
        expect(beforeStop?.points.filter((point) => point.beat === 2 || point.beat === 6)).toEqual([]);
        expect(beforeStop?.points.map(({ beat, value }) => [beat, value])).toEqual([
            [0, 0.2],
            [9, expect.closeTo(0.9, 8)],
            [10, expect.closeTo(0.6, 8)],
            [10, expect.closeTo(0.6, 8)],
            [10, 0.2],
            [12, 0.2],
        ]);
        expect(beforeStop?.writePassComp).toBeUndefined();
        expect(rawBeforeStop).toEqual(beforeStop);
        expect(beforeStopNotices).toContainEqual([expect.stringMatching(/held.*session/), 'error']);
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(beforeStop);
        expect(rawGainLane()).toEqual(beforeStop);
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action' || entry.action.type !== 'restoreAutomationLanePoints') {
            throw new Error('Expected the replacement lane Touch recording history.');
        }
        expect(entry.action.payload).not.toHaveProperty('comp');
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(replacement);
        expect(rawGainLane()).toEqual(replacement);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(beforeStop);
        expect(rawGainLane()).toEqual(beforeStop);
    });

    it('keeps the admitted Write start when the first real fader sample arrives later', async () => {
        const before = structuredClone(gainLane());
        await recordFader(0.4, [[4, 0.4]]);
        const after = structuredClone(gainLane());
        expect(
            after.writePassComp?.passes.map(({ kind, startBeat, endBeat }) => ({ kind, startBeat, endBeat }))
        ).toEqual([
            { kind: 'original', startBeat: 2, endBeat: 8 },
            { kind: 'recorded', startBeat: 2, endBeat: 8 },
        ]);
        expect(after.points.map(({ id: _id, ...point }) => point)).toEqual([
            before.points[0],
            { beat: 4, value: expect.closeTo(0.4, 8), curve: 'linear', tension: 0 },
            { beat: 8, value: expect.closeTo(0.4, 8), curve: 'linear', tension: 0 },
            before.points[1],
        ]);
        expect(rawGainLane()).toEqual(after);
        expect(getAutomationValueAtBeat(after.id, 3)).toBeCloseTo(0.35, 8);
        expect(getAutomationValueAtBeat(after.id, 6)).toBeCloseTo(0.4, 8);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(after);
        expect(rawGainLane()).toEqual(after);
    });

    it('keeps ordinary Latch input independently undoable when the same run enters Gain Write', async () => {
        const before = structuredClone(gainLane());
        let ordinary: ReturnType<typeof gainLane> | undefined;
        let rawOrdinary: ReturnType<typeof gainLane> | undefined;
        await act(async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'latch' } });
        });
        await recordFader(
            0.7,
            [
                [2, 0.3],
                [4, 0.5],
                [6, 0.4],
                [7, 0.7],
            ],
            undefined,
            async (index) => {
                if (index === 2) {
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'write' },
                    });
                    resetHistory();
                }
                if (index === 3) {
                    flushAutomergeStorageWrites();
                    ordinary = structuredClone(gainLane());
                    rawOrdinary = structuredClone(rawGainLane());
                }
            }
        );
        expect(ordinary?.points.map(({ beat, value }) => [beat, value])).toEqual([
            [0, 0.2],
            [2, expect.closeTo(0.3, 8)],
            [4, expect.closeTo(0.5, 8)],
            [12, 0.2],
        ]);
        expect(ordinary?.writePassComp).toBeUndefined();
        expect(rawOrdinary).toEqual(ordinary);
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toEqual([
            expect.objectContaining({ startBeat: 6, endBeat: 8 }),
        ]);
        expect(rawGainLane()).toEqual(after);
        const history = undoHistoryStore.value?.past;
        expect(history?.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))).toEqual([
            'setTrackGain',
            'restoreAutomationLanePoints',
            'restoreAutomationLanePoints',
        ]);
        const ordinaryEntry = history?.[1];
        if (ordinaryEntry?.kind !== 'action' || ordinaryEntry.action.type !== 'restoreAutomationLanePoints') {
            throw new Error('Expected the ordinary Latch recording history before Gain Write.');
        }
        expect(ordinaryEntry.action.payload).not.toHaveProperty('comp');
        for (const expected of [ordinary, before]) {
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(gainLane()).toEqual(expected);
            expect(rawGainLane()).toEqual(expected);
        }
        for (const expected of [ordinary, after]) {
            await act(async () => {
                await redo();
            });
            expect(gainLane()).toEqual(expected);
            expect(rawGainLane()).toEqual(expected);
        }
    });

    it('keeps older mirrored history reachable when ordinary Latch restores exactly the legacy knots before Write', async () => {
        await act(async () => {
            restoreAutomationSnapshot({
                lanes: [
                    {
                        ...gainLane(),
                        points: [0, 2, 4, 12].map((beat) => ({ beat, value: 0.4, curve: 'linear', tension: 0 })),
                    },
                ],
            });
            flushAutomergeStorageWrites();
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'latch' } });
        });
        const legacy = structuredClone(gainLane());
        resetHistory();
        await act(async () => {
            await executeAppAction({ type: 'setTrackPan', payload: { trackId: 'track', pan: 0.25, expectedPan: 0 } });
        });
        const olderEntryId = undoHistoryStore.value?.past.at(-1)?.id;
        expect(olderEntryId).toBeDefined();
        let ordinary: ReturnType<typeof gainLane> | undefined;
        await recordFader(
            0.7,
            [
                [2, 0.4],
                [4, 0.4],
                [6, 0.5],
                [7, 0.7],
            ],
            undefined,
            async (index) => {
                if (index === 2) {
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'write' },
                    });
                }
                if (index === 3) {
                    ordinary = structuredClone(gainLane());
                }
            }
        );
        expect(ordinary).toEqual(legacy);
        const expectedTypes = ['setTrackPan', 'setAutomationMode', 'setTrackGain', 'restoreAutomationLanePoints'];
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(expectedTypes);
        const entryIds = undoHistoryStore.value?.past.map((entry) => entry.id);
        expect(entryIds?.[0]).toBe(olderEntryId);
        stampSessionUndoWitness();
        await vi.waitFor(() => {
            const mirror = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!);
            expect(mirror.past).toHaveLength(expectedTypes.length);
        });
        await act(async () => {
            clearHandlerRegistry();
            registerProductionCommandHandlers(
                getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => false })
            );
            reconcileSessionUndoForProject({
                projectId: readWalkProjectId(),
                captureWitness: captureDurableDocumentWitness,
            });
        });
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(entryIds);
        for (const type of [...expectedTypes].reverse()) {
            expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({ kind: 'action', action: { type } });
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(gainLane()).toEqual(legacy);
            expect(rawGainLane()).toEqual(legacy);
        }
        expect(trackStore.value?.tracks.find((track) => track.id === 'track')?.pan).toBe(0);
        const document = getCrdtDoc<{ tracks: NonNullable<typeof trackStore.value> }>('root');
        expect(document?.tracks.tracks.find((track) => track.id === 'track')?.pan).toBe(0);
    });

    it('keeps ordinary input before a manual point made before the first Write pass publishes', async () => {
        const before = structuredClone(gainLane());
        let ordinary: ReturnType<typeof gainLane> | undefined;
        let manual: ReturnType<typeof gainLane> | undefined;
        let rawOrdinary: ReturnType<typeof gainLane> | undefined;
        let rawManual: ReturnType<typeof gainLane> | undefined;
        await act(async () => {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'latch' } });
        });
        await recordFader(
            0.7,
            [
                [2, 0.3],
                [4, 0.5],
                [6, 0.4],
                [7, 0.7],
            ],
            undefined,
            async (index) => {
                if (index === 2) {
                    await executeAppAction({
                        type: 'setAutomationMode',
                        payload: { trackId: 'track', mode: 'write' },
                    });
                    resetHistory();
                }
                if (index === 3) {
                    flushAutomergeStorageWrites();
                    ordinary = structuredClone(gainLane());
                    rawOrdinary = structuredClone(rawGainLane());
                    await insertAutomationLanePoints(gainLane(), {
                        kind: 'point',
                        point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
                    });
                    manual = structuredClone(gainLane());
                    rawManual = structuredClone(rawGainLane());
                }
            }
        );
        if (!ordinary || !manual) {
            throw new Error('Expected the ordinary recording and its intervening manual point.');
        }
        expect(rawOrdinary).toEqual(ordinary);
        expect(rawManual).toEqual(manual);
        expect(ordinary.writePassComp).toBeUndefined();
        expect(manual.writePassComp).toBeUndefined();
        expect(manual.points).not.toEqual(ordinary.points);
        const after = structuredClone(gainLane());
        expect(getAutomationValueAtBeat(after.id, 9)).toBe(0.55);
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toEqual([
            expect.objectContaining({ startBeat: 6, endBeat: 8 }),
        ]);
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { action: 'restoreAutomationLanePoints', before, after: ordinary },
            { action: 'insertAutomationLanePoints', before: ordinary, after: manual },
            { action: 'setTrackGain', before: manual, after: manual },
            { action: 'restoreAutomationLanePoints', before: manual, after },
        ];
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(transitions.map((transition) => transition.action));
        const ordinaryEntry = undoHistoryStore.value?.past[0];
        if (ordinaryEntry?.kind !== 'action' || ordinaryEntry.action.type !== 'restoreAutomationLanePoints') {
            throw new Error('Expected the ordinary points-only history before the manual point.');
        }
        expect(ordinaryEntry.action.payload).not.toHaveProperty('comp');
        for (const transition of [...transitions].reverse()) {
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(gainLane()).toEqual(transition.before);
            expect(rawGainLane()).toEqual(transition.before);
        }
        for (const transition of transitions) {
            await act(async () => {
                await redo();
            });
            expect(gainLane()).toEqual(transition.after);
            expect(rawGainLane()).toEqual(transition.after);
        }
    });

    it('replays each owned lap around a manual lane insertion in the order the producer made them', async () => {
        const before = structuredClone(gainLane());
        const observed: Array<ReturnType<typeof gainLane>> = [];
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await recordFader(
            0.9,
            [
                [2, 0.4],
                [7, 0.5],
                [2, 0.8],
                [7, 0.9],
            ],
            undefined,
            async (index) => {
                if (index !== 3) {
                    return;
                }
                observed.push(structuredClone(gainLane()));
                await insertAutomationLanePoints(gainLane(), {
                    kind: 'point',
                    point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
                });
                observed.push(structuredClone(gainLane()));
            }
        );
        expect(observed).toHaveLength(2);
        const [firstLap, manual] = observed;
        if (!firstLap || !manual) {
            throw new Error('Expected the completed lap and the intervening manual edit.');
        }
        const after = structuredClone(gainLane());
        expect(firstLap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(manual.writePassComp).toEqual(firstLap.writePassComp);
        expect(manual.points).not.toEqual(firstLap.points);
        expect(after.points).not.toEqual(manual.points);
        expect(getAutomationValueAtBeat(after.id, 9)).toBe(0.55);
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { action: 'restoreAutomationLanePoints', before, after: firstLap },
            { action: 'insertAutomationLanePoints', before: firstLap, after: manual },
            { action: 'setTrackGain', before: manual, after: manual },
            { action: 'restoreAutomationLanePoints', before: manual, after },
        ];
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(transitions.map((transition) => transition.action));
        for (const transition of [...transitions].reverse()) {
            expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
                kind: 'action',
                action: { type: transition.action },
            });
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(gainLane()).toEqual(transition.before);
            expect(rawGainLane()).toEqual(transition.before);
        }
        for (const transition of transitions) {
            expect(undoHistoryStore.value?.future[0]).toMatchObject({
                kind: 'action',
                action: { type: transition.action },
            });
            await act(async () => {
                await redo();
            });
            expect(gainLane()).toEqual(transition.after);
            expect(rawGainLane()).toEqual(transition.after);
        }
    });
});
