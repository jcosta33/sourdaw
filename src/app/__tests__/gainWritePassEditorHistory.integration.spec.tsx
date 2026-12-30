import * as Automerge from '@automerge/automerge';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { timelineViewStore, trackStore } from '#/modules/Arrangement/stores';
import { type AutomationStoreState } from '#/modules/Automation/stores';
import { insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import { CommandPalette } from '#/modules/CommandInterface/presentations/views';
import { captureProjectRootIdentity, getCrdtDoc, replaceCrdtDocInLineage } from '#/modules/CrdtDocument/useCases';
import { AutomationBottomPanel } from '#/modules/TimelineEditor/presentations/views';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { closeCommandPalette, toggleCommandPalette } from '#/modules/WorkspaceShell/useCases';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    gainLane,
    rawGainLane,
    playAt,
    resetHistory,
    setCursorBeat,
    setupGainWritePassFixture,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

class MeasuredResizeObserver implements ResizeObserver {
    constructor(private readonly receive: ResizeObserverCallback) {}

    observe(target: Element): void {
        const size = [{ inlineSize: 480, blockSize: 180 }];
        this.receive(
            [
                {
                    target,
                    contentRect: new DOMRect(0, 0, 480, 180),
                    borderBoxSize: size,
                    contentBoxSize: size,
                    devicePixelContentBoxSize: size,
                },
            ],
            this
        );
    }

    unobserve(): void {}
    disconnect(): void {}
}

async function doubleClickExteriorPoint(): Promise<void> {
    const row = screen.getByRole('group', { name: 'Gain automation lane' });
    const points = row.querySelectorAll('[data-auto-point]');
    const index = gainLane().points.findIndex((point) => point.beat === 9);
    expect(points).toHaveLength(gainLane().points.length);
    const capture = points[index]?.querySelector('circle');
    if (!capture) {
        throw new Error('Expected the rendered exterior Gain point capture circle.');
    }
    await act(async () => {
        fireEvent.doubleClick(capture);
    });
}

async function chooseScaleAutomation(): Promise<void> {
    await act(async () => {
        toggleCommandPalette();
    });
    const input = screen.getByRole('combobox');
    await act(async () => {
        fireEvent.change(input, { target: { value: 'Scale Automation' } });
    });
    const option = screen.getByRole('option', { name: /Scale Automation/ });
    expect(option).toHaveAttribute('aria-disabled', 'false');
    await act(async () => {
        fireEvent.click(option);
    });
    await vi.waitFor(() => expect(screen.queryByRole('combobox')).not.toBeInTheDocument());
}

function gainPointCapture(pointId: string): SVGCircleElement {
    const row = screen.getByRole('group', { name: 'Gain automation lane' });
    const points = row.querySelectorAll('[data-auto-point]');
    const index = gainLane().points.findIndex((point) => point.id === pointId);
    expect(points).toHaveLength(gainLane().points.length);
    const capture = points[index]?.querySelector('circle');
    if (!capture) {
        throw new Error('Expected the identified Gain point capture circle.');
    }
    return capture;
}

async function gestureGain(samples: Array<[number, number]>): Promise<void> {
    const fader = screen.getByRole('slider', { name: 'Gain Comp gain' });
    const cap = fader.querySelector('[data-role="fader-cap"]');
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track');
    const lastSample = samples.at(-1);
    if (!cap || !track || !lastSample) {
        throw new Error('Expected the real Gain fader and its complete gesture samples.');
    }
    const startPosition = faderValueToPosition(track.gain, 0, FADER_MAX_GAIN, 'gain');
    await act(async () => {
        fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
        for (const [beat, value] of samples) {
            setCursorBeat(beat);
            const position = faderValueToPosition(value, 0, FADER_MAX_GAIN, 'gain');
            fireEvent.pointerMove(fader, { pointerId: 1, clientY: 50 + (startPosition - position) * 100 });
        }
        fireEvent.pointerUp(fader, { button: 0, pointerId: 1 });
    });
    await vi.waitFor(() =>
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'action',
            action: { type: 'setTrackGain', payload: { gain: expect.closeTo(lastSample[1], 8) } },
        })
    );
}

const edits = [
    {
        name: 'the expanded Gain point double-click',
        apply: doubleClickExteriorPoint,
        entry: { kind: 'callback', label: 'Delete automation point' },
        pointsAfter: (lane: ReturnType<typeof gainLane>) => lane.points.filter((point) => point.beat !== 9),
    },
    {
        name: 'the live Scale Automation palette option',
        apply: chooseScaleAutomation,
        entry: { kind: 'action', action: { type: 'scaleAutomation' } },
        pointsAfter: (lane: ReturnType<typeof gainLane>) =>
            lane.points.map((point) => ({ ...point, value: point.value * 1.2 })),
    },
];

describe('Gain Write history through reachable manual editors', () => {
    beforeEach(() => {
        setupGainWritePassFixture();
        vi.stubGlobal('ResizeObserver', MeasuredResizeObserver);
        closeCommandPalette();
        render(
            <TooltipProvider>
                <AutomationBottomPanel />
                <CommandPalette />
            </TooltipProvider>
        );
    });
    afterEach(teardownGainWritePassFixture);

    it('refuses a queued Gain point double-click after an identical same-root lane replacement', async () => {
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'point',
                point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
            });
        });
        resetHistory();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await playAt(2);
        await gestureGain([
            [2, 0.4],
            [7, 0.5],
            [2, 0.6],
        ]);
        const before = structuredClone(gainLane());
        expect(before.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(rawGainLane()).toEqual(before);
        const rootIdentity = captureProjectRootIdentity();
        const originalObjectId = Automerge.getObjectId(rawGainLane());
        expect(originalObjectId).toEqual(expect.any(String));
        const history = undoHistoryStore.value;
        if (!history) {
            throw new Error('Expected the existing fader history before the queued point edit.');
        }
        const historyIds = history.past.map((entry) => entry.id);
        vi.mocked(notifyUser).mockClear();
        const row = screen.getByRole('group', { name: 'Gain automation lane' });
        const points = row.querySelectorAll('[data-auto-point]');
        expect(points).toHaveLength(before.points.length);
        const index = before.points.findIndex((point) => point.beat === 9);
        const capture = points[index]?.querySelector('circle');
        if (!capture) {
            throw new Error('Expected the exterior Gain point capture circle before its queued deletion.');
        }
        let replacementObjectId: ReturnType<typeof Automerge.getObjectId> | undefined;
        let beforeInstall: ReturnType<typeof gainLane> | undefined;
        let installed: ReturnType<typeof gainLane> | undefined;
        let historyAtInstall: string[] | undefined;
        await act(async () => {
            fireEvent.doubleClick(capture);
            beforeInstall = structuredClone(rawGainLane());
            historyAtInstall = undoHistoryStore.value?.past.map((entry) => entry.id);
            const current = getCrdtDoc<{ automation: AutomationStoreState }>('root');
            if (!current) {
                throw new Error('Expected the current project before the queued handler resumes.');
            }
            const replacement = Automerge.change(Automerge.clone(current), (draft) => {
                const laneIndex = draft.automation.lanes.findIndex((lane) => lane.id === 'gain-ride');
                if (laneIndex < 0) {
                    throw new Error('Expected the Gain lane in the same-root descendant.');
                }
                draft.automation.lanes[laneIndex] = before;
            });
            replaceCrdtDocInLineage({ id: 'root', doc: replacement });
            replacementObjectId = Automerge.getObjectId(rawGainLane());
            installed = structuredClone(rawGainLane());
        });
        await vi.waitUntil(
            () =>
                vi.mocked(notifyUser).mock.calls.length > 0 || undoHistoryStore.value?.past.length !== historyIds.length
        );
        flushAutomergeStorageWrites();
        expect(captureProjectRootIdentity()).toBe(rootIdentity);
        expect(replacementObjectId).toEqual(expect.any(String));
        expect(replacementObjectId).not.toBe(originalObjectId);
        expect(beforeInstall).toEqual(before);
        expect(installed).toEqual(before);
        expect(historyAtInstall).toEqual(historyIds);
        expect(Automerge.getObjectId(rawGainLane())).toBe(replacementObjectId);
        expect(transportStore.value?.isPlaying).toBe(true);
        expect(gainLane()).toEqual(before);
        expect(rawGainLane()).toEqual(before);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(historyIds);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/changed/), 'warning');
    });

    it('keeps recording history through a real Gain point drag after an exact Escape cancel', async () => {
        await act(async () => {
            await insertAutomationLanePoints(gainLane(), {
                kind: 'point',
                point: { beat: 9, value: 0.55, curve: 'linear', tension: 0 },
            });
        });
        const before = structuredClone(gainLane());
        resetHistory();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await playAt(2);
        await gestureGain([
            [2, 0.4],
            [7, 0.5],
            [2, 0.6],
        ]);
        const firstLap = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(firstLap);
        expect(firstLap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        const point = firstLap.points.find((candidate) => candidate.beat === 9);
        const pixelsPerBeat = timelineViewStore.value?.pixelsPerBeat;
        if (!point?.id || !pixelsPerBeat) {
            throw new Error('Expected the exterior Gain identity and live timeline geometry.');
        }
        const pointId = point.id;
        const capture = gainPointCapture(pointId);
        const cx = capture.getAttribute('cx');
        const cy = capture.getAttribute('cy');
        if (cx === null || cy === null) {
            throw new Error('Expected the actual Gain point coordinates.');
        }
        const x = Number(cx);
        const y = Number(cy);
        const laneObjectId = Automerge.getObjectId(rawGainLane());
        expect(laneObjectId).toEqual(expect.any(String));
        const history = undoHistoryStore.value;
        if (!history) {
            throw new Error('Expected the real fader history before the point drag.');
        }
        const historyIds = history.past.map((entry) => entry.id);
        const movedPoints = firstLap.points.map((candidate) => {
            if (candidate.id === pointId) {
                return { ...candidate, beat: 10 };
            }
            return candidate;
        });
        await act(async () => {
            fireEvent.mouseDown(capture, { button: 0, clientX: x, clientY: y });
            fireEvent.mouseMove(window, { clientX: x + pixelsPerBeat, clientY: y, shiftKey: true });
        });
        expect(gainLane().points).toEqual(movedPoints);
        await vi.waitFor(() => expect(rawGainLane().points).toEqual(movedPoints));
        expect(gainLane().writePassComp).toEqual(firstLap.writePassComp);
        await act(async () => {
            fireEvent.keyDown(window, { key: 'Escape' });
        });
        expect(gainLane()).toEqual(firstLap);
        await vi.waitFor(() => expect(rawGainLane()).toEqual(firstLap));
        expect(Automerge.getObjectId(rawGainLane())).toBe(laneObjectId);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(historyIds);
        expect(transportStore.value?.isPlaying).toBe(true);
        await act(async () => {
            fireEvent.mouseDown(gainPointCapture(pointId), { button: 0, clientX: x, clientY: y });
            fireEvent.mouseMove(window, { clientX: x + pixelsPerBeat, clientY: y, shiftKey: true });
            fireEvent.mouseUp(window, { button: 0, clientX: x + pixelsPerBeat, clientY: y, shiftKey: true });
        });
        expect(gainLane().points).toEqual(movedPoints);
        await vi.waitFor(() => expect(rawGainLane().points).toEqual(movedPoints));
        const manual = structuredClone(gainLane());
        expect(manual.writePassComp).toEqual(firstLap.writePassComp);
        expect(Automerge.getObjectId(rawGainLane())).toBe(laneObjectId);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
            kind: 'callback',
            label: 'Move automation point',
        });
        expect(transportStore.value?.isPlaying).toBe(true);
        await gestureGain([[7, 0.9]]);
        setCursorBeat(8);
        await act(async () => {
            await stopPlayback();
        });
        flushAutomergeStorageWrites();
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(after.points.find((candidate) => candidate.id === pointId)).toEqual({ ...point, beat: 10 });
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before, after: before },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before, after: firstLap },
            { entry: { kind: 'callback', label: 'Move automation point' }, before: firstLap, after: manual },
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before: manual, after: manual },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before: manual, after },
        ];
        const publishedHistory = undoHistoryStore.value?.past.slice();
        for (const transition of [...transitions].reverse()) {
            const head = undoHistoryStore.value?.past.at(-1);
            let consumed = false;
            await act(async () => {
                consumed = (await undo()).headConsumed;
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.before);
            expect(rawGainLane()).toEqual(transition.before);
            expect(consumed).toBe(true);
            expect(head).toMatchObject(transition.entry);
        }
        expect(publishedHistory).toHaveLength(transitions.length);
        for (const [index, transition] of transitions.entries()) {
            expect(publishedHistory?.[index]).toMatchObject(transition.entry);
            expect(undoHistoryStore.value?.future[0]).toMatchObject(transition.entry);
            await act(async () => {
                await redo();
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.after);
            expect(rawGainLane()).toEqual(transition.after);
        }
    });

    it('keeps the original curve reachable through grouped exterior removal between Write laps', async () => {
        await act(async () => {
            for (const point of [
                { pointId: 'batch-exterior-left', beat: 9, value: 0.55 },
                { pointId: 'batch-exterior-right', beat: 10, value: 0.65 },
            ]) {
                await executeAppAction({
                    type: 'addAutomationPoint',
                    payload: { laneId: 'gain-ride', ...point, curve: 'linear', tension: 0 },
                });
            }
        });
        const before = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(before);
        resetHistory();
        transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 2, loopEnd: 8 });
        await playAt(2);
        await gestureGain([
            [2, 0.4],
            [7, 0.5],
            [2, 0.6],
        ]);
        const firstLap = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(firstLap);
        expect(firstLap.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        const left = firstLap.points.find((point) => point.id === 'batch-exterior-left');
        const right = firstLap.points.find((point) => point.id === 'batch-exterior-right');
        if (!left || !right) {
            throw new Error('Expected both distinct existing exterior automation identities.');
        }
        expect(left).toMatchObject({ beat: 9, value: 0.55 });
        expect(right).toMatchObject({ beat: 10, value: 0.65 });
        const groupId = 'gain-write-exterior-removal';
        let result: Awaited<ReturnType<typeof executeAppActionBatch>> | undefined;
        await act(async () => {
            result = await executeAppActionBatch(
                [
                    {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: 'gain-ride',
                            pointIndex: firstLap.points.indexOf(left),
                            pointId: 'batch-exterior-left',
                            expectedPoint: left,
                        },
                    },
                    {
                        type: 'removeAutomationPoint',
                        payload: {
                            laneId: 'gain-ride',
                            pointIndex: firstLap.points.indexOf(right),
                            pointId: 'batch-exterior-right',
                            expectedPoint: right,
                        },
                    },
                ],
                { groupId, groupLabel: 'Remove exterior automation points' }
            );
        });
        expect(result).toMatchObject({ status: 'committed' });
        const manual = structuredClone(gainLane());
        const remainingPoints = firstLap.points.filter((point) => point.id !== left.id && point.id !== right.id);
        expect(manual.points).toEqual(remainingPoints);
        expect(manual.writePassComp).toEqual(firstLap.writePassComp);
        expect(rawGainLane()).toEqual(manual);
        const group = undoHistoryStore.value?.past.filter((entry) => entry.groupId === groupId);
        expect(group).toHaveLength(2);
        expect(group).toMatchObject([
            { kind: 'action', action: { type: 'removeAutomationPoint', payload: { pointId: left.id } } },
            { kind: 'action', action: { type: 'removeAutomationPoint', payload: { pointId: right.id } } },
        ]);
        expect(transportStore.value?.isPlaying).toBe(true);
        await gestureGain([[7, 0.9]]);
        setCursorBeat(8);
        await act(async () => {
            await stopPlayback();
        });
        flushAutomergeStorageWrites();
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(after.points.some((point) => point.id === left.id || point.id === right.id)).toBe(false);
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before, after: before },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before, after: firstLap },
            {
                entry: { kind: 'action', action: { type: 'removeAutomationPoint' }, groupId },
                before: firstLap,
                after: manual,
            },
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before: manual, after: manual },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before: manual, after },
        ];
        const publishedHistory = undoHistoryStore.value?.past.slice();
        for (const transition of [...transitions].reverse()) {
            const head = undoHistoryStore.value?.past.at(-1);
            let consumed = false;
            await act(async () => {
                consumed = (await undo()).headConsumed;
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.before);
            expect(rawGainLane()).toEqual(transition.before);
            expect(consumed).toBe(true);
            expect(head).toMatchObject(transition.entry);
        }
        const historyTypes = publishedHistory?.map((entry) => {
            if (entry.kind === 'action') {
                return entry.action.type;
            }
            return entry.kind;
        });
        expect(historyTypes).toEqual([
            'setTrackGain',
            'restoreAutomationLanePoints',
            'removeAutomationPoint',
            'removeAutomationPoint',
            'setTrackGain',
            'restoreAutomationLanePoints',
        ]);
        for (const transition of transitions) {
            expect(undoHistoryStore.value?.future[0]).toMatchObject(transition.entry);
            await act(async () => {
                await redo();
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.after);
            expect(rawGainLane()).toEqual(transition.after);
        }
    });

    it.each(edits)('keeps the initial curve reachable after $name between Write laps', async (edit) => {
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
        await playAt(2);
        await gestureGain([
            [2, 0.4],
            [7, 0.5],
            [2, 0.6],
        ]);
        const firstLap = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(firstLap);
        if (!firstLap.writePassComp) {
            throw new Error('Expected the completed first Write lap before its manual edit.');
        }
        expect(firstLap.writePassComp.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(transportStore.value?.isPlaying).toBe(true);
        const expectedPoints = edit.pointsAfter(firstLap);
        await edit.apply();
        await vi.waitFor(() => expect(gainLane().points).toEqual(expectedPoints));
        await vi.waitFor(() => expect(rawGainLane().points).toEqual(expectedPoints));
        const manual = structuredClone(gainLane());
        expect(rawGainLane()).toEqual(manual);
        expect(manual.points).toEqual(edit.pointsAfter(firstLap));
        expect(manual.writePassComp).toEqual(firstLap.writePassComp);
        expect(transportStore.value?.isPlaying).toBe(true);
        await gestureGain([[7, 0.9]]);
        setCursorBeat(8);
        await act(async () => {
            await stopPlayback();
        });
        flushAutomergeStorageWrites();
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(after.writePassComp?.passes).toEqual(expect.arrayContaining(firstLap.writePassComp.passes));
        expect(after.points).not.toEqual(manual.points);
        expect(after.points.find((point) => point.beat === 9)).toEqual(manual.points.find((point) => point.beat === 9));
        expect(rawGainLane()).toEqual(after);
        const transitions = [
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before, after: before },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before, after: firstLap },
            { entry: edit.entry, before: firstLap, after: manual },
            { entry: { kind: 'action', action: { type: 'setTrackGain' } }, before: manual, after: manual },
            { entry: { kind: 'action', action: { type: 'restoreAutomationLanePoints' } }, before: manual, after },
        ];
        const publishedHistory = undoHistoryStore.value?.past.slice();
        for (const transition of [...transitions].reverse()) {
            const head = undoHistoryStore.value?.past.at(-1);
            let consumed = false;
            await act(async () => {
                consumed = (await undo()).headConsumed;
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.before);
            expect(rawGainLane()).toEqual(transition.before);
            expect(consumed).toBe(true);
            expect(head).toMatchObject(transition.entry);
        }
        expect(publishedHistory).toHaveLength(transitions.length);
        for (const [index, transition] of transitions.entries()) {
            expect(publishedHistory?.[index]).toMatchObject(transition.entry);
            expect(undoHistoryStore.value?.future[0]).toMatchObject(transition.entry);
            await act(async () => {
                await redo();
            });
            flushAutomergeStorageWrites();
            expect(gainLane()).toEqual(transition.after);
            expect(rawGainLane()).toEqual(transition.after);
        }
    });
});
