import * as Automerge from '@automerge/automerge';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAutomergeStoragePort } from '#/infra/store/storage/automergeStorageRuntime';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat } from '#/modules/Automation/useCases';
import { undoHistoryStore, undoStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc, projectCrdtToStores, replaceCrdtDocInLineage } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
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

describe('Gain Write recording ownership through production composition', () => {
    beforeEach(setupGainWritePassFixture);
    afterEach(teardownGainWritePassFixture);

    it('undoes and redoes uninterrupted loop passes as one exact recording segment', async () => {
        const before = structuredClone(gainLane());
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await recordFader(0.9, [
            [2, 0.4],
            [7, 0.5],
            [2, 0.8],
            [7, 0.9],
        ]);
        const after = structuredClone(gainLane());
        const passes = after.writePassComp?.passes;
        expect(passes?.map((pass) => ({ kind: pass.kind, startBeat: pass.startBeat, endBeat: pass.endBeat }))).toEqual([
            { kind: 'original', startBeat: 2, endBeat: 7 },
            { kind: 'recorded', startBeat: 2, endBeat: 7 },
            { kind: 'original', startBeat: 7, endBeat: 8 },
            { kind: 'recorded', startBeat: 2, endBeat: 8 },
        ]);
        expect(passes?.[2]?.points).toEqual(passes?.[1]?.points);
        expect(passes?.[2]?.points.map(({ id: _id, ...point }) => point)).toEqual([
            before.points[0],
            { beat: 2, value: expect.closeTo(0.4, 8), curve: 'linear', tension: 0 },
            { beat: 7, value: expect.closeTo(0.5, 8), curve: 'linear', tension: 0 },
            before.points[1],
        ]);
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['setTrackGain', 'restoreAutomationLanePoints']);
        expect(rawGainLane()).toEqual(after);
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

    it('keeps a refused fader loop pass intact when Stop retries it and replays its exact recording history', async () => {
        const before = structuredClone(gainLane());
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the validated project publication boundary.');
        }
        let deny = true;
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (deny && input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the ending loop pass.');
            }
        };
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        try {
            await recordFader(
                0.9,
                [
                    [2, 0.4],
                    [7, 0.5],
                    [2, 0.8],
                    [7, 0.9],
                ],
                () => {
                    expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Press Stop again'), 'error');
                    expect(rawGainLane().points).toEqual(before.points);
                    resetHistory();
                    deny = false;
                },
                (index) => {
                    if (index === 2) {
                        configureAutomergeStoragePort({
                            ...port,
                            mutateDoc: (input) => {
                                refuse(input);
                                port.mutateDoc(input);
                            },
                            mutateDocValidated: (input) => {
                                refuse(input);
                                mutateValidated(input);
                            },
                        });
                    }
                }
            );
            expect(transportStore.value?.isPlaying).toBe(false);
            const after = structuredClone(gainLane());
            expect(rawGainLane()).toEqual(after);
            expect(after.writePassComp?.passes).toHaveLength(2);
            expect(after.points).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ beat: 2, value: expect.closeTo(0.4, 8) }),
                    expect.objectContaining({ beat: 7, value: expect.closeTo(0.5, 8) }),
                ])
            );
            expect(getAutomationValueAtBeat(after.id, 4.5)).toBeCloseTo(0.45);
            expect(undoStore.value?.past).toHaveLength(1);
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
            await act(async () => {
                await stopPlayback();
            });
            expect(gainLane()).toEqual(after);
            expect(undoStore.value?.past).toHaveLength(1);
        } finally {
            configureAutomergeStoragePort(port);
        }
    });

    it.each(['touch', 'latch'] as const)(
        'replays a completed Write lap followed by a real %s fader gesture without stale compound history',
        async (mode) => {
            const before = structuredClone(gainLane());
            let completedPasses: ReturnType<typeof gainLane>['writePassComp'];
            let completedValue: ReturnType<typeof getAutomationValueAtBeat> | undefined;
            let changedMode: string | undefined;
            transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
            await recordFader(
                0.7,
                [
                    [2, 0.4],
                    [7, 0.5],
                    [2, 0.8],
                    [4, 0.6],
                    [6, 0.7],
                ],
                undefined,
                async (index) => {
                    if (index === 3) {
                        completedPasses = structuredClone(gainLane().writePassComp);
                        completedValue = getAutomationValueAtBeat(gainLane().id, 4.5);
                        await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode } });
                        changedMode = trackStore.value!.tracks.find((track) => track.id === 'track')?.automationMode;
                    }
                }
            );
            expect(completedPasses?.passes).toHaveLength(2);
            expect(completedValue).toBeCloseTo(0.45);
            expect(changedMode).toBe(mode);
            expect(transportStore.value?.isPlaying).toBe(false);
            const after = structuredClone(gainLane());
            expect(rawGainLane()).toEqual(after);
            expect(rawGainLane().points).toEqual(
                expect.arrayContaining([expect.objectContaining({ beat: 6, value: expect.closeTo(0.7, 8) })])
            );
            expect(getAutomationValueAtBeat(after.id, 5)).toBeCloseTo(0.65);
            const heldEndValues: Array<number | null> = [];
            if (mode === 'latch') {
                heldEndValues.push(getAutomationValueAtBeat(after.id, 6));
            }
            const expectedHeldEndValue = expect.closeTo(0.7, 2);
            expect(heldEndValues).toEqual(mode === 'latch' ? [expectedHeldEndValue] : []);
            expect(after.writePassComp?.passes).toHaveLength(2);
            const historyLength = undoStore.value!.past.length;
            expect(historyLength).toBeGreaterThan(0);
            let undoCount = 0;
            while (undoStore.value!.past.length > 0) {
                expect(undoCount).toBeLessThan(historyLength);
                await act(async () => {
                    expect((await undo()).headConsumed).toBe(true);
                });
                expect(rawGainLane()).toEqual(gainLane());
                undoCount += 1;
            }
            expect(gainLane()).toEqual(before);
            for (let index = 0; index < undoCount; index += 1) {
                await act(async () => {
                    await redo();
                });
                expect(rawGainLane()).toEqual(gainLane());
            }
            expect(gainLane()).toEqual(after);
        }
    );

    it('undoes ordinary recording after a peer edit without crossing the completed Write segment', async () => {
        let peerBaseline: ReturnType<typeof gainLane> | undefined;
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await recordFader(
            0.7,
            [
                [2, 0.4],
                [7, 0.5],
                [2, 0.8],
                [4, 0.6],
                [6, 0.7],
            ],
            undefined,
            async (index) => {
                if (index !== 3) {
                    return;
                }
                const current = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                if (!current) {
                    throw new Error('Expected the completed Write project before the peer edit.');
                }
                const peer = Automerge.change(Automerge.clone(current), (draft) => {
                    const lane = draft.automation.lanes.find((candidate) => candidate.id === 'gain-ride');
                    if (!lane) {
                        throw new Error('Expected the peer Gain lane.');
                    }
                    lane.points.splice(1, 0, {
                        id: 'peer-gain-point',
                        beat: 3,
                        value: 0.9,
                        curve: 'linear',
                        tension: 0,
                    });
                });
                replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
                projectCrdtToStores();
                peerBaseline = structuredClone(gainLane());
                await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'touch' } });
            }
        );
        const after = structuredClone(gainLane());
        expect(peerBaseline?.points).toContainEqual(
            expect.objectContaining({ id: 'peer-gain-point', beat: 3, value: 0.9 })
        );
        expect(peerBaseline?.writePassComp?.passes).toHaveLength(2);
        expect(after.points).toContainEqual(expect.objectContaining({ beat: 6, value: expect.closeTo(0.7, 8) }));
        expect(after.points).not.toEqual(peerBaseline?.points);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(peerBaseline);
        expect(rawGainLane()).toEqual(peerBaseline);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(after);
        expect(rawGainLane()).toEqual(after);
    });

    it('preserves another fader Touch release when a later Gain loop candidate is refused', async () => {
        const touchTrack = createTrack({
            id: 'touch-track',
            name: 'Touch Comp',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        await act(async () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: [...trackStore.value!.tracks, { ...touchTrack, gain: 0.8, automationMode: 'touch' }],
            });
            automationStore.set({
                lanes: [
                    ...automationStore.value!.lanes,
                    { ...structuredClone(gainLane()), id: 'touch-ride', trackId: touchTrack.id },
                ],
            });
            transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
            flushAutomergeStorageWrites();
        });
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the validated project publication boundary.');
        }
        const beforeTouch = structuredClone(
            automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')!.points
        );
        const beforeGain = structuredClone(gainLane());
        let denyGain = false;
        let rawAtFirstRefusal: ReturnType<typeof gainLane>['points'] | undefined | null = null;
        const refuseGainCandidate = (document: { readonly [key: string]: unknown }): void => {
            const state = document.automation;
            if (
                denyGain &&
                typeof state === 'object' &&
                state !== null &&
                'lanes' in state &&
                Array.isArray(state.lanes) &&
                state.lanes.some(
                    (lane: unknown) =>
                        typeof lane === 'object' &&
                        lane !== null &&
                        'id' in lane &&
                        lane.id === 'gain-ride' &&
                        'writePassComp' in lane
                )
            ) {
                if (rawAtFirstRefusal === null) {
                    const committed = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                    rawAtFirstRefusal = structuredClone(
                        committed?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points
                    );
                }
                throw new AutomergeStorageWriteConflictError('Fixture refuses only the Gain compound candidate.');
            }
        };
        let releasedPoints: ReturnType<typeof gainLane>['points'] = [];
        let rawBeforeGain: ReturnType<typeof gainLane>['points'] | undefined;
        let rawBeforeStop: ReturnType<typeof gainLane>['points'] | undefined;
        let beforeStopNotices: Array<Parameters<typeof notifyUser>> = [];
        let gainBeforeStop: ReturnType<typeof gainLane> | undefined;
        try {
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) =>
                    port.mutateDoc({
                        ...input,
                        changeFn: (document) => {
                            input.changeFn(document);
                            refuseGainCandidate(document);
                        },
                    }),
                mutateDocValidated: (input) =>
                    mutateValidated({
                        ...input,
                        validateDocument: (document) => {
                            input.validateDocument(document);
                            refuseGainCandidate(document);
                        },
                    }),
            });
            await recordFader(
                0.9,
                [
                    [2, 0.4],
                    [7, 0.5],
                    [2, 0.8],
                    [7, 0.9],
                ],
                () => {
                    const raw = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                    rawBeforeStop = raw?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points;
                    beforeStopNotices = vi.mocked(notifyUser).mock.calls.slice();
                    gainBeforeStop = structuredClone(gainLane());
                },
                (index) => {
                    if (index !== 2) {
                        return;
                    }
                    const fader = screen.getByRole('slider', { name: 'Touch Comp gain' });
                    const cap = fader.querySelector('[data-role="fader-cap"]');
                    if (!cap) {
                        throw new Error('Expected the real Touch fader cap.');
                    }
                    denyGain = true;
                    setCursorBeat(5);
                    fireEvent.pointerDown(cap, { button: 0, pointerId: 3, clientY: 50 });
                    const firstDelta =
                        faderValueToPosition(0.8, 0, FADER_MAX_GAIN, 'gain') -
                        faderValueToPosition(0.3, 0, FADER_MAX_GAIN, 'gain');
                    fireEvent.pointerMove(fader, { pointerId: 3, clientY: 50 + firstDelta * 100 });
                    setCursorBeat(6);
                    const delta =
                        faderValueToPosition(0.8, 0, FADER_MAX_GAIN, 'gain') -
                        faderValueToPosition(0.6, 0, FADER_MAX_GAIN, 'gain');
                    fireEvent.pointerMove(fader, { pointerId: 3, clientY: 50 + delta * 100 });
                    fireEvent.pointerUp(fader, { button: 0, pointerId: 3 });
                    releasedPoints = structuredClone(
                        automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')!.points
                    );
                    const raw = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                    rawBeforeGain = raw?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points;
                }
            );
            expect(releasedPoints).not.toEqual(beforeTouch);
            expect(rawBeforeGain).toEqual(beforeTouch);
            expect(beforeStopNotices).toContainEqual([expect.stringContaining('Press Stop again'), 'error']);
            expect(rawAtFirstRefusal).toEqual(releasedPoints);
            expect(gainBeforeStop).toEqual(beforeGain);
            expect(releasedPoints).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ beat: 5, value: expect.closeTo(0.3, 8) }),
                    expect.objectContaining({ beat: 6, value: expect.closeTo(0.6, 8) }),
                ])
            );
            expect(rawBeforeStop).toEqual([
                ...releasedPoints.filter((point) => point.beat < 7),
                { beat: 7, value: 0.6, curve: 'linear', tension: 0 },
                { beat: 7, value: 0.2, curve: 'linear', tension: 0 },
                ...releasedPoints.filter((point) => point.beat >= 7),
            ]);
            const settledTouchPoints = rawBeforeStop;
            expect(transportStore.value?.isPlaying).toBe(false);
            expect(automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(
                settledTouchPoints
            );
            const rawAfterStop = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            expect(rawAfterStop?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(
                settledTouchPoints
            );
            expect(gainLane()).toEqual(beforeGain);
            expect(rawGainLane()).toEqual(beforeGain);
            const entry = undoHistoryStore.value?.past.at(-1);
            if (entry?.kind !== 'action' || entry.action.type !== 'restoreAutomationLanePoints') {
                throw new Error('Expected the ordinary Touch recording entry while Gain remains pending.');
            }
            expect(entry.action.payload.laneId).toBe('touch-ride');
            expect(entry.action.payload).not.toHaveProperty('comp');
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(beforeTouch);
            const rawAfterUndo = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            expect(rawAfterUndo?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(
                beforeTouch
            );
            await act(async () => {
                await redo();
            });
            expect(automationStore.value!.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(
                settledTouchPoints
            );
            const rawAfterRedo = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            expect(rawAfterRedo?.automation.lanes.find((lane) => lane.id === 'touch-ride')?.points).toEqual(
                settledTouchPoints
            );
            expect(rawGainLane()).toEqual(beforeGain);
        } finally {
            configureAutomergeStoragePort(port);
        }
    });

    it('finishes Stop and retains an unpublished pass through idle retries until the same owner can publish once', async () => {
        const before = structuredClone(gainLane());
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the real validated project publication boundary.');
        }
        let deny = true;
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (deny && input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the same-lane publication.');
            }
        };
        await recordFader(0.4, [[2, 0.4]], () => {
            resetHistory();
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) => {
                    refuse(input);
                    port.mutateDoc(input);
                },
                mutateDocValidated: (input) => {
                    refuse(input);
                    mutateValidated(input);
                },
            });
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Press Stop again'), 'error');
        await act(async () => {
            await stopPlayback();
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);

        deny = false;
        await act(async () => {
            await stopPlayback();
        });
        const published = structuredClone(gainLane());
        expect(published.writePassComp?.passes).toHaveLength(2);
        expect(published.writePassComp?.passes[1]).toMatchObject({ startBeat: 2, endBeat: 8 });
        expect(getAutomationValueAtBeat(published.id, 5)).toBeCloseTo(0.4);
        expect(undoStore.value?.past).toHaveLength(1);
        await act(async () => {
            await stopPlayback();
        });
        expect(gainLane()).toEqual(published);
        expect(undoStore.value?.past).toHaveLength(1);
        configureAutomergeStoragePort(port);
    });

    it('does not send samples from a removed lane into a recreated lane with the same logical id', async () => {
        await recordFader(0.4, [[2, 0.4]], async () => {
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
            resetHistory();
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(gainLane().points).toEqual([]);
        expect(gainLane().writePassComp).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
        await act(async () => {
            await stopPlayback();
        });
        expect(gainLane().points).toEqual([]);
        expect(gainLane().writePassComp).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('defers a retained Gain retry while an ordinary Touch gesture keeps its point-only history', async () => {
        const port = getAutomergeStoragePort();
        const mutateValidated = port?.mutateDocValidated;
        if (!port || !mutateValidated) {
            throw new Error('Expected the project publication boundary.');
        }
        const refuse = (input: Parameters<typeof port.mutateDoc>[0]): void => {
            if (input.changedKeys.includes('automation')) {
                throw new AutomergeStorageWriteConflictError('Fixture holds the Gain publication.');
            }
        };
        await recordFader(0.4, [[2, 0.4]], () => {
            configureAutomergeStoragePort({
                ...port,
                mutateDoc: (input) => {
                    refuse(input);
                    port.mutateDoc(input);
                },
                mutateDocValidated: (input) => {
                    refuse(input);
                    mutateValidated(input);
                },
            });
        });
        configureAutomergeStoragePort(port);
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 'track' ? { ...track, automationMode: 'touch' } : track
            ),
        });
        flushAutomergeStorageWrites();
        await recordFader(0.6, [[2, 0.6]], resetHistory);
        expect(gainLane().writePassComp).toBeUndefined();
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action') {
            throw new Error('Expected the ordinary Touch recording inverse.');
        }
        expect(entry.action.type).toBe('restoreAutomationLanePoints');
        expect(entry.action.payload).not.toHaveProperty('comp');
        expect(transportStore.value?.isPlaying).toBe(false);
        await act(async () => {
            await stopPlayback();
        });
        expect(gainLane().writePassComp?.passes).toHaveLength(2);
        expect(getAutomationValueAtBeat(gainLane().id, 5)).toBeCloseTo(0.4);
    });
});
