import * as Automerge from '@automerge/automerge';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { setTimeOperationDependencies } from '#/modules/Arrangement/useCases';
import { captureOfflineRenderInput, readAudioEngine, renderOfflineInput } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import {
    getAutomationValueAtBeat,
    insertAutomationLanePoints,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    getCrdtDoc,
    inspectCurrentAgentProjectRepairState,
    projectCrdtToStores,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { projectStore } from '#/modules/Project/stores';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
    stopPlayback,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';
import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

import { readWalkProjectId } from './editUndoWalkBoot';
import {
    gainLane,
    playAt,
    rawGainLane,
    recordFader,
    resetHistory,
    setCursorBeat,
    setupGainWritePassFixture,
    swipeFirstPass,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Gain = ReturnType<ReturnType<typeof createMockAudioContext>['createGain']>;
const offlineGains: Gain[] = [];

class GainOfflineContext {
    constructor(channels: number, length: number, sampleRate: number) {
        const context = createMockAudioContext();
        const createGain = context.createGain;
        context.sampleRate = sampleRate;
        context.baseLatency = 0;
        context.outputLatency = 0;
        context.createGain = vi.fn(() => {
            const node = createGain();
            offlineGains.push(node);
            return node;
        });
        return Object.assign(context, {
            length,
            startRendering: async () => context.createBuffer(channels, length, sampleRate),
        });
    }
}

function installOfflineContext(): void {
    vi.stubGlobal('OfflineAudioContext', GainOfflineContext);
}

type Brief = NonNullable<typeof projectStore.value>['productionBrief'];

function rawBrief() {
    return getCrdtDoc<{ projectMeta: { productionBrief: Brief } }>('root')?.projectMeta.productionBrief;
}

async function prepareProtectedComp(startBeat: number, endBeat: number) {
    await executeAppAction({
        type: 'restoreAutomationLanePoints',
        payload: {
            laneId: gainLane().id,
            points: [2, 8].map((beat) => ({ beat, value: 0.2, curve: 'linear', tension: 0 })),
        },
    });
    await recordFader(0.4);
    await recordFader(0.7);
    const source = gainLane().writePassComp?.passes.find((pass) => pass.kind === 'recorded');
    const current = projectStore.value?.productionBrief;
    if (!source || !current) {
        throw new Error('Expected recorded Gain passes and the project brief.');
    }
    const brief: Brief = {
        ...structuredClone(current),
        revision: current.revision + 1,
        updatedAt: current.updatedAt + 1,
        locks: [
            ...current.locks,
            {
                id: 'gain-comp-range-lock',
                scope: { kind: 'range', startBeat, endBeat },
                statement: 'Preserve this Gain interval',
                createdAt: current.updatedAt + 1,
            },
        ],
    };
    await executeAppAction({
        type: 'setProductionBrief',
        payload: { expectedRevision: current.revision, brief },
    });
    expect(projectStore.value?.productionBrief).toEqual(brief);
    expect(rawBrief()).toEqual(brief);
    expect(gainLane().points.map((point) => point.beat)).toEqual([2, 8]);
    expect(source.points.map((point) => point.beat)).toEqual([2, 8]);
    const sourceValue = expect.closeTo(0.4, 8);
    const activeValue = expect.closeTo(0.7, 8);
    expect(source.points.map((point) => point.value)).toEqual([sourceValue, sourceValue]);
    expect(gainLane().points.map((point) => point.value)).toEqual([activeValue, activeValue]);
    resetHistory();
    vi.mocked(notifyUser).mockClear();
    return { passId: source.id, before: structuredClone(gainLane()), brief };
}

describe('Gain Write pass comp through production composition', () => {
    beforeEach(() => {
        setupGainWritePassFixture();
        offlineGains.length = 0;
    });
    afterEach(teardownGainWritePassFixture);

    it('refuses Gain comp across an interior protected range without changing lane or history', async () => {
        const { passId, before, brief } = await prepareProtectedComp(4, 6);
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'recorded-pass-region',
                passId,
                startBeat: 2,
                endBeat: 8,
            });
        });
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        expect(projectStore.value?.productionBrief).toEqual(brief);
        expect(rawBrief()).toEqual(brief);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('was refused'), 'warning');
    });

    it('admits Gain comp ending where protection starts and preserves its closing exterior', async () => {
        const { passId, brief } = await prepareProtectedComp(8, 9);
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'recorded-pass-region',
                passId,
                startBeat: 2,
                endBeat: 8,
            });
        });
        expect(getAutomationValueAtBeat(gainLane().id, 5)).toBeCloseTo(0.4, 8);
        expect(getAutomationValueAtBeat(gainLane().id, 8)).toBeCloseTo(0.7, 8);
        expect(getAutomationValueAtBeat(gainLane().id, 9)).toBeCloseTo(0.7, 8);
        expect(rawGainLane()).toEqual(gainLane());
        expect(projectStore.value?.productionBrief).toEqual(brief);
        expect(rawBrief()).toEqual(brief);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('retains the actual prior exterior when a longer Write pass overwrites a newly covered range', async () => {
        await recordFader(0.4);
        const earlierPasses = structuredClone(gainLane().writePassComp!.passes);
        const original = earlierPasses.find((pass) => pass.kind === 'original');
        expect(original?.points.every((point) => point.value === 0.2)).toBe(true);
        expect(getAutomationValueAtBeat(gainLane().id, 9)).toBeCloseTo(0.35, 8);
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'point',
                point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
            });
        });
        const priorPoint = structuredClone(gainLane().points.find((point) => point.beat === 9));
        const priorValue = getAutomationValueAtBeat(gainLane().id, 9);
        expect(priorValue).toBeCloseTo(0.55, 8);
        expect(priorPoint?.id).toBeDefined();
        await recordFader(0.7, [[2, 0.7]], () => setCursorBeat(10));
        const longer = structuredClone(gainLane());
        const comp = longer.writePassComp;
        if (!comp) {
            throw new Error('Expected the longer recorded Gain pass.');
        }
        const recordedPasses = comp.passes.filter((pass) => pass.kind === 'recorded');
        expect(recordedPasses.map((pass) => [pass.startBeat, pass.endBeat])).toEqual([
            [2, 8],
            [2, 10],
        ]);
        expect(getAutomationValueAtBeat(longer.id, 9)).toBeCloseTo(0.7, 8);
        expect(comp.passes.filter((pass) => earlierPasses.some((earlier) => earlier.id === pass.id))).toEqual(
            earlierPasses
        );
        const source = comp.passes.find(
            (pass) => pass.kind === 'original' && pass.startBeat <= 8.5 && pass.endBeat >= 9.5
        );
        expect(source).toBeDefined();
        if (!source) {
            throw new Error('Expected the actual prior source covering the newly overwritten Gain range.');
        }
        expect(source.points).toContainEqual(priorPoint);
        const exteriorBeats = [1, 8.25, 9.5, 9.75, 11];
        const exteriorValues = exteriorBeats.map((beat) => getAutomationValueAtBeat(longer.id, beat));
        resetHistory();
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'recorded-pass-region',
                passId: source.id,
                startBeat: 8.5,
                endBeat: 9.5,
            });
        });
        const selected = structuredClone(gainLane());
        expect(getAutomationValueAtBeat(selected.id, 9)).toBe(priorValue);
        expect(exteriorBeats.map((beat) => getAutomationValueAtBeat(selected.id, beat))).toEqual(exteriorValues);
        expect(selected.writePassComp?.passes).toEqual(comp.passes);
        expect(selected.writePassComp?.selection).toContainEqual({ passId: source.id, startBeat: 8.5, endBeat: 9.5 });
        expect(rawGainLane()).toEqual(selected);
        expect(undoStore.value?.past).toHaveLength(1);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(longer);
        expect(rawGainLane()).toEqual(longer);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(selected);
        expect(rawGainLane()).toEqual(selected);
    });

    it('moves recorded Gain sources and selection through Insert Time with exact undo and redo', async () => {
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        await recordFader(0.4);
        resetHistory();
        const before = structuredClone(gainLane());
        const comp = before.writePassComp;
        const recorded = comp?.passes.find((pass) => pass.kind === 'recorded');
        if (!comp || !recorded) {
            throw new Error('Expected a recorded Gain source before inserting time.');
        }

        await act(async () => {
            await executeAppAction({ type: 'insertTime', payload: { atBeat: 2, durationBeats: 3 } });
        });
        flushAutomergeStorageWrites();
        const shifted = structuredClone(gainLane());
        const shiftedPoint = (point: (typeof before.points)[number]) => ({
            ...point,
            beat: point.beat < 2 ? point.beat : point.beat + 3,
        });
        expect(shifted.points).toEqual(before.points.map(shiftedPoint));
        expect(shifted.writePassComp).toEqual({
            ...comp,
            editPoints: comp.editPoints.map(shiftedPoint),
            passes: comp.passes.map((pass) => ({
                ...pass,
                startBeat: 5,
                endBeat: 11,
                points: pass.points.map(shiftedPoint),
            })),
            selection: [{ passId: recorded.id, startBeat: 5, endBeat: 11 }],
        });
        expect(rawGainLane()).toEqual(shifted);
        expect(undoStore.value?.past).toHaveLength(1);

        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(shifted);
        expect(rawGainLane()).toEqual(shifted);
    });

    it('records real fader passes, swipes a prior interval, and replays it after a cold document projection', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        const recorded = structuredClone(gainLane());
        expect(recorded.writePassComp?.passes.map((pass) => pass.kind)).toEqual(['original', 'recorded', 'recorded']);
        expect(new Set(recorded.writePassComp?.passes.map((pass) => pass.id)).size).toBe(3);
        expect(screen.queryByText(/No takes yet/)).not.toBeInTheDocument();
        resetHistory();

        await swipeFirstPass();
        const selected = structuredClone(gainLane());
        expect(getAutomationValueAtBeat(selected.id, 3)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(selected.id, 4)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(selected.id, 5)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(selected.id, 6)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(selected.id, 7)).toBeCloseTo(0.7);
        expect(screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
        expect(undoStore.value?.past).toHaveLength(1);
        await vi.waitFor(() =>
            expect(JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!).past).toHaveLength(1)
        );
        const document = getCrdtDoc('root');
        if (!document) {
            throw new Error('Expected the committed project document.');
        }
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: Automerge.load(Automerge.save(document)) });
            projectCrdtToStores({ resetProjections: true });
            clearHandlerRegistry();
            registerProductionCommandHandlers(
                getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => false })
            );
            reconcileSessionUndoForProject({
                projectId: readWalkProjectId(),
                captureWitness: captureDurableDocumentWitness,
            });
        });
        expect(gainLane()).toEqual(selected);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(recorded);
        await act(async () => {
            await redo();
        });
        expect(gainLane()).toEqual(selected);
    });

    it('feeds the chosen source to the real live scheduler and offline AudioParam schedule at discriminating frames', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        await swipeFirstPass();
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) =>
                track.id === 'track' ? { ...track, automationMode: 'read' } : track
            ),
        });
        flushAutomergeStorageWrites();
        const schedule = vi.spyOn(readAudioEngine(), 'scheduleTrackGain');
        for (const [beat, expected] of [
            [3, 0.7],
            [5, 0.4],
            [7, 0.7],
        ]) {
            schedule.mockClear();
            await playAt(beat!);
            await vi.waitFor(() => expect(schedule).toHaveBeenCalledWith('track', expect.closeTo(expected!, 8), 0));
            const call = schedule.mock.calls.find(([track]) => track === 'track');
            expect(Math.round(call![2] * 48_000)).toBe(0);
            await stopPlayback();
        }
        installOfflineContext();
        const input = captureOfflineRenderInput({ durationBeats: 10, sampleRate: 48_000, tailSeconds: 0 });
        await renderOfflineInput(input);
        const scheduled = offlineGains.find((node) =>
            node.gain.setValueAtTime.mock.calls.some(
                ([value, seconds]) =>
                    Math.abs(Number(value) - 0.4) < 1e-8 && Math.round(Number(seconds) * 48_000) === 96_000
            )
        );
        expect(scheduled).toBeDefined();
        expect(scheduled!.gain.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.7, 8), 3);
        expect(scheduled!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.7, 8), 2);
    });

    it('reports an unsupported nonlinear boundary through the user conflict route without history or writes', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        const lane = gainLane();
        automationStore.set({
            lanes: [
                {
                    ...lane,
                    points: [
                        { beat: 2, value: 0.7, curve: 'exponential', tension: 0.5 },
                        { beat: 8, value: 0.3, curve: 'linear', tension: 0 },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        resetHistory();
        const before = structuredClone(gainLane());
        const button = screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' });
        const strip = button.parentElement?.querySelector('[role="presentation"]');
        if (!strip) {
            throw new Error('Expected the inherited swipe strip.');
        }
        await act(async () => {
            fireEvent.pointerDown(strip, { pointerId: 2, isPrimary: true, button: 0, buttons: 1, clientX: 200 / 3 });
            fireEvent.pointerUp(strip, { pointerId: 2, button: 0, clientX: 400 / 3 });
        });
        await vi.waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('outside curve'), 'warning')
        );
        expect(gainLane()).toEqual(before);
        expect(undoStore.value?.past).toHaveLength(0);
    });

    it('reselects the curve the point merger admitted when close samples collapse', async () => {
        await recordFader(0.9, [
            [2, 0.3],
            [2.02, 0.9],
            [7, 0.9],
        ]);
        const admitted = getAutomationValueAtBeat(gainLane().id, 2.01);
        expect(admitted).toBeGreaterThan(0.8);
        await recordFader(0.7);
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' }));
        });
        await vi.waitFor(() => expect(getAutomationValueAtBeat(gainLane().id, 2.01)).toBeCloseTo(admitted!, 10));
    });

    it('reopens competing first captures without losing either source and undoes a later explicit source choice', async () => {
        const base = getCrdtDoc('root');
        if (!base) {
            throw new Error('Expected the project before either first capture.');
        }
        const peerBase = Automerge.clone(base);
        await recordFader(0.4);
        const left = getCrdtDoc('root');
        if (!left) {
            throw new Error('Expected the first peer recording.');
        }
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: peerBase });
            projectCrdtToStores({ resetProjections: true });
        });
        resetHistory();
        await recordFader(0.7);
        const right = getCrdtDoc('root');
        if (!right) {
            throw new Error('Expected the independent peer recording.');
        }
        const reopened = Automerge.load<Record<string, unknown>>(
            Automerge.save(Automerge.merge(Automerge.clone(left), Automerge.clone(right)))
        );
        const beforeProjection = Automerge.getHeads(reopened);
        await act(async () => {
            replaceCrdtDocInLineage({ id: 'root', doc: reopened });
            projectCrdtToStores({ resetProjections: true });
        });
        const merged = structuredClone(gainLane());
        const passes = merged.writePassComp!.passes.filter((pass) => pass.kind === 'recorded');
        expect(passes).toHaveLength(2);
        expect(passes.some((pass) => pass.points.some((point) => Math.abs(point.value - 0.4) < 1e-8))).toBe(true);
        expect(passes.some((pass) => pass.points.some((point) => Math.abs(point.value - 0.7) < 1e-8))).toBe(true);
        expect(Automerge.getHeads(getCrdtDoc('root')!)).toEqual(beforeProjection);
        const rawValue = getAutomationValueAtBeat(merged.id, 5);
        expect([0.4, 0.7].some((value) => Math.abs(value - rawValue!) < 1e-8)).toBe(true);
        const activeId = merged.writePassComp!.selection[0]?.passId;
        expect(
            passes
                .find((pass) => pass.id === activeId)
                ?.points.some((point) => Math.abs(point.value - rawValue!) < 1e-8)
        ).toBe(true);
        resetHistory();
        const sourceIndex = passes.findIndex((pass) => pass.points.some((point) => Math.abs(point.value - 0.4) < 1e-8));
        await act(async () => {
            fireEvent.click(
                screen.getByRole('button', { name: `Comp Gain pass ${sourceIndex + 1} across its full pass` })
            );
        });
        await vi.waitFor(() => expect(getAutomationValueAtBeat(merged.id, 5)).toBeCloseTo(0.4));
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(merged);
        await act(async () => {
            await redo();
        });
        expect(getAutomationValueAtBeat(merged.id, 5)).toBeCloseTo(0.4);
        expect(gainLane().writePassComp!.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
    });

    it('holds a serialized peer merge for repair when its winning comp is valid but a losing source is malformed', async () => {
        const base = getCrdtDoc<{ automation: AutomationStoreState }>('root');
        if (!base) {
            throw new Error('Expected the original project for the peer fork.');
        }
        await recordFader(0.4);
        const captured = structuredClone(gainLane());
        const comp = captured.writePassComp;
        if (!comp) {
            throw new Error('Expected a real captured Gain source.');
        }
        expect(inspectCurrentAgentProjectRepairState()).toBeNull();
        const malformed = structuredClone(comp);
        malformed.passes[0]!.startBeat = 8;
        malformed.passes[0]!.endBeat = 2;
        const fork = (actor: string, state: NonNullable<typeof captured.writePassComp>) =>
            Automerge.change(Automerge.clone(base, { actor }), (draft) => {
                const lane = draft.automation.lanes.find((candidate) => candidate.id === captured.id);
                if (!lane) {
                    throw new Error('Expected the peer Gain owner.');
                }
                lane.points = captured.points;
                lane.writePassComp = state;
            });
        const merged = Automerge.load<typeof base>(
            Automerge.save(Automerge.merge(fork('ff'.repeat(16), comp), fork('11'.repeat(16), malformed)))
        );
        const raw = merged.automation.lanes.find((lane) => lane.id === captured.id);
        if (!raw) {
            throw new Error('Expected the serialized peer owner.');
        }
        const alternatives = Automerge.getConflicts(raw, 'writePassComp');
        expect(raw.writePassComp).toEqual(comp);
        expect(Object.values(alternatives ?? {})).toHaveLength(2);
        expect(Object.values(alternatives ?? {})).toEqual(expect.arrayContaining([comp, malformed]));
        const beforeAlternatives = JSON.stringify(alternatives);
        const beforeHeads = Automerge.getHeads(merged);
        const beforeAutomation = structuredClone(automationStore.value);
        const beforeTracks = structuredClone(trackStore.value);
        await act(async () => {
            expect(() => {
                replaceCrdtDocInLineage({ id: 'root', doc: merged });
                projectCrdtToStores({ resetProjections: true });
            }).not.toThrow();
        });
        expect(agentProjectRepairStateStore.value).toMatchObject({
            status: 'repair-required',
            rawProjectRetained: true,
        });
        expect(inspectCurrentAgentProjectRepairState()).toMatchObject({ status: 'repair-required' });
        expect(automationStore.value).toEqual(beforeAutomation);
        expect(trackStore.value).toEqual(beforeTracks);
        const current = getCrdtDoc<{ automation: AutomationStoreState }>('root');
        const retained = current?.automation.lanes.find((lane) => lane.id === captured.id);
        if (!current || !retained) {
            throw new Error('Expected the retained raw peer document.');
        }
        expect(Automerge.getHeads(current)).toEqual(beforeHeads);
        expect(JSON.stringify(Automerge.getConflicts(retained, 'writePassComp'))).toBe(beforeAlternatives);
    });

    it.each(['live points', 'pass identity', 'source points', 'operation evidence'])(
        'rejects duplicate identities in %s while source snapshots have independent namespaces',
        async (target) => {
            await recordFader(0.4);
            const current = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            if (!current) {
                throw new Error('Expected the captured Gain document.');
            }
            expect(captureAgentProjectInspectionState({ projectDocument: current, targetIds: [] })).toMatchObject({
                projectInvariantsValid: true,
            });
            const invalid = Automerge.change(Automerge.clone(current), (draft) => {
                const lane = draft.automation.lanes.find((candidate) => candidate.id === 'gain-ride');
                const comp = lane?.writePassComp;
                const source = comp?.passes.find((pass) => pass.kind === 'recorded');
                if (!lane || !comp || !source) {
                    throw new Error('Expected the recorded Gain snapshot.');
                }
                if (target === 'pass identity') {
                    source.id = lane.id;
                    comp.selection = [{ passId: lane.id, startBeat: 2, endBeat: 8 }];
                    return;
                }
                const points = target === 'live points' ? lane.points : comp.editPoints;
                const snapshot = target === 'source points' ? source.points : points;
                snapshot[0]!.id = 'duplicate-gain-point';
                snapshot[1]!.id = 'duplicate-gain-point';
            });
            expect(captureAgentProjectInspectionState({ projectDocument: invalid, targetIds: [] })).toMatchObject({
                projectInvariantsValid: false,
            });
        }
    );

    it('uses the static fader as the exterior when active points were cleared but prior sources remain', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        automationStore.set({ lanes: [{ ...gainLane(), points: [] }] });
        flushAutomergeStorageWrites();
        const cleared = structuredClone(gainLane());
        resetHistory();
        await swipeFirstPass();
        expect(getAutomationValueAtBeat(gainLane().id, 3)).toBeCloseTo(0.7);
        expect(getAutomationValueAtBeat(gainLane().id, 5)).toBeCloseTo(0.4);
        expect(getAutomationValueAtBeat(gainLane().id, 7)).toBeCloseTo(0.7);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(gainLane()).toEqual(cleared);
    });
});
