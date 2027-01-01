import * as Automerge from '@automerge/automerge';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { type AutomationStoreState } from '#/modules/Automation/stores';
import { insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, isAppActionConflictError, redo, undo } from '#/modules/Command/useCases';
import { captureProjectRootIdentity, getCrdtDoc, replaceCrdtDocInLineage } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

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

describe('Gain Write recording across point removal and staged raw authority', () => {
    beforeEach(setupGainWritePassFixture);
    afterEach(teardownGainWritePassFixture);

    it('keeps both completed Write laps separately undoable around a stable exterior point removal', async () => {
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'point',
                point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
            });
        });
        const before = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(before);
        resetHistory();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        const observed: Array<ReturnType<typeof gainLane>> = [];
        const rawObserved: Array<ReturnType<typeof gainLane>> = [];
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
                rawObserved.push(structuredClone(rawGainLane()));
                const pointIndex = gainLane().points.findIndex((point) => point.beat === 9);
                const point = gainLane().points[pointIndex];
                if (!point?.id) {
                    throw new Error('Expected the existing unique exterior point identity.');
                }
                await executeAppAction({
                    type: 'removeAutomationPoint',
                    payload: { laneId: 'gain-ride', pointIndex, pointId: point.id, expectedPoint: point },
                });
                observed.push(structuredClone(gainLane()));
                rawObserved.push(structuredClone(rawGainLane()));
            }
        );
        expect(observed).toHaveLength(2);
        expect(rawObserved).toEqual(observed);
        const [firstLap, removed] = observed;
        if (!firstLap || !removed) {
            throw new Error('Expected the completed first lap and the landed exterior removal.');
        }
        expect(firstLap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(firstLap.points.find((point) => point.beat === 9)).toMatchObject({ value: 0.55 });
        expect(removed.points).toEqual(firstLap.points.filter((point) => point.beat !== 9));
        expect(removed.writePassComp).toEqual(firstLap.writePassComp);
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(after.points).not.toEqual(removed.points);
        expect(after.points.find((point) => point.beat === 9)).toBeUndefined();
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { action: 'restoreAutomationLanePoints', before, after: firstLap },
            { action: 'removeAutomationPoint', before: firstLap, after: removed },
            { action: 'setTrackGain', before: removed, after: removed },
            { action: 'restoreAutomationLanePoints', before: removed, after },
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

    it('publishes a scoped Gain wrap and its Stop while the original raw lane remains live', async () => {
        const rootIdentity = captureProjectRootIdentity();
        const laneObjectId = Automerge.getObjectId(rawGainLane());
        expect(laneObjectId).toEqual(expect.any(String));
        let staged: ReturnType<typeof gainLane> | undefined;
        let rawBeforeCommit: ReturnType<typeof gainLane> | undefined;
        const onCommitted = vi.fn();
        await recordFader(
            0.7,
            [
                [2, 0.4],
                [7, 0.7],
            ],
            async () => {
                setCursorBeat(2);
                const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track');
                if (!track) {
                    throw new Error('Expected the track owning the scoped Gain wrap.');
                }
                await executeAppAction(
                    { type: 'setTrackGain', payload: { trackId: 'track', gain: 0.8, expectedGain: track.gain } },
                    {
                        shouldCommit: () => {
                            staged = structuredClone(gainLane());
                            rawBeforeCommit = structuredClone(rawGainLane());
                            return true;
                        },
                        onCommitted,
                    }
                );
                setCursorBeat(8);
            }
        );
        expect(staged?.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(rawBeforeCommit?.writePassComp).toBeUndefined();
        expect(staged?.points).not.toEqual(rawBeforeCommit?.points);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(Automerge.getObjectId(rawGainLane())).toBe(laneObjectId);
        expect(onCommitted).toHaveBeenCalledOnce();
        expect(gainLane().writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(rawGainLane()).toEqual(gainLane());
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringMatching(/held.*session/), 'error');
    });

    it('rejects a staged Gain wrap after an identical same-root raw lane replacement', async () => {
        const before = structuredClone(gainLane());
        const rootIdentity = captureProjectRootIdentity();
        const laneObjectId = Automerge.getObjectId(rawGainLane());
        expect(laneObjectId).toEqual(expect.any(String));
        let staged: ReturnType<typeof gainLane> | undefined;
        let rawAtStage: ReturnType<typeof gainLane> | undefined;
        let replacement: ReturnType<typeof getCrdtDoc<{ automation: AutomationStoreState }>>;
        let replacementObjectId: ReturnType<typeof Automerge.getObjectId> | undefined;
        let failure: unknown;
        let beforeStop: ReturnType<typeof gainLane> | undefined;
        let rawBeforeStop: ReturnType<typeof gainLane> | undefined;
        let historyBeforeStop: NonNullable<typeof undoHistoryStore.value>['past'] = [];
        let authorizedGain: number | undefined;
        let engineGainsBeforeStop: number[] = [];
        const onCommitted = vi.fn();
        await recordFader(
            0.7,
            [
                [2, 0.4],
                [7, 0.7],
            ],
            async () => {
                resetHistory();
                vi.mocked(notifyUser).mockClear();
                setCursorBeat(2);
                const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track');
                if (!track) {
                    throw new Error('Expected the track owning the staged Gain write.');
                }
                authorizedGain = track.gain;
                const engineGain = vi.spyOn(readAudioEngine(), 'setTrackGain');
                try {
                    await executeAppAction(
                        { type: 'setTrackGain', payload: { trackId: 'track', gain: 0.8, expectedGain: track.gain } },
                        {
                            shouldCommit: () => {
                                staged = structuredClone(gainLane());
                                const original = structuredClone(rawGainLane());
                                rawAtStage = original;
                                const current = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                                if (!current) {
                                    throw new Error('Expected the original project during the owned Gain stage.');
                                }
                                const peer = Automerge.change(Automerge.clone(current), (draft) => {
                                    const index = draft.automation.lanes.findIndex((lane) => lane.id === 'gain-ride');
                                    if (index < 0) {
                                        throw new Error('Expected the raw lane being replaced by its descendant.');
                                    }
                                    draft.automation.lanes[index] = original;
                                });
                                replaceCrdtDocInLineage({ id: 'root', doc: peer });
                                replacement = peer;
                                replacementObjectId = Automerge.getObjectId(rawGainLane());
                                return true;
                            },
                            onCommitted,
                        }
                    );
                } catch (error) {
                    failure = error;
                }
                engineGainsBeforeStop = engineGain.mock.calls
                    .filter(([trackId]) => trackId === 'track')
                    .map(([, gain]) => gain);
                engineGain.mockRestore();
                beforeStop = structuredClone(gainLane());
                rawBeforeStop = structuredClone(rawGainLane());
                const history = undoHistoryStore.value;
                if (!history) {
                    throw new Error('Expected the recording history before Stop.');
                }
                historyBeforeStop = history.past.slice();
                setCursorBeat(8);
            }
        );
        if (!isAppActionConflictError(failure)) {
            console.info('Gain staged refusal diagnostic', {
                failure,
                beforeStop,
                rawBeforeStop,
                stopped: structuredClone(gainLane()),
                rawStopped: structuredClone(rawGainLane()),
                historyBeforeStop: historyBeforeStop.map((entry) => entry.kind),
                historyAfterStop: undoHistoryStore.value?.past.map((entry) => entry.kind),
                notices: vi.mocked(notifyUser).mock.calls.slice(),
                authorizedGain,
                engineGainsBeforeStop,
            });
        }
        expect(staged?.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(staged?.points).not.toEqual(before.points);
        expect(rawAtStage).toEqual(before);
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(replacementObjectId).toEqual(expect.any(String));
        expect(replacementObjectId).not.toBe(laneObjectId);
        expect(onCommitted).not.toHaveBeenCalled();
        expect(beforeStop).toEqual(before);
        expect(rawBeforeStop).toEqual(before);
        expect(historyBeforeStop).toEqual([]);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track')?.gain).toBeCloseTo(0.7, 8);
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        expect(getCrdtDoc('root')).toEqual(replacement);
        expect(Automerge.getObjectId(rawGainLane())).toBe(replacementObjectId);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/held.*session/), 'error');
        await act(async () => {
            await stopPlayback();
        });
        flushAutomergeStorageWrites();
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        expect(getCrdtDoc('root')).toEqual(replacement);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(authorizedGain).toBeCloseTo(0.7, 8);
        expect(engineGainsBeforeStop.length).toBeGreaterThan(0);
        expect(engineGainsBeforeStop[0]).toBe(0.8);
        expect(engineGainsBeforeStop.at(-1)).toBeCloseTo(0.7, 8);
        expect(isAppActionConflictError(failure)).toBe(true);
    });
});
