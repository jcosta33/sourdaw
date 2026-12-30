import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { redo, undo } from '#/modules/Command/useCases';
import { CommandPalette } from '#/modules/CommandInterface/presentations/views';
import { AutomationBottomPanel } from '#/modules/TimelineEditor/presentations/views';
import { transportStore } from '#/modules/Transport/stores';
import { closeCommandPalette, toggleCommandPalette } from '#/modules/WorkspaceShell/useCases';

import {
    gainLane,
    rawGainLane,
    recordFader,
    resetHistory,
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
    await act(async () => {
        render(
            <TooltipProvider>
                <AutomationBottomPanel />
            </TooltipProvider>
        );
    });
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
        render(<CommandPalette />);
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
    });
    afterEach(teardownGainWritePassFixture);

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
                const firstLap = structuredClone(gainLane());
                observed.push(firstLap);
                rawObserved.push(structuredClone(rawGainLane()));
                const expectedPoints = edit.pointsAfter(firstLap);
                await edit.apply();
                await vi.waitFor(() => expect(gainLane().points).toEqual(expectedPoints));
                await vi.waitFor(() => expect(rawGainLane().points).toEqual(expectedPoints));
                observed.push(structuredClone(gainLane()));
                rawObserved.push(structuredClone(rawGainLane()));
            }
        );
        expect(observed).toHaveLength(2);
        expect(rawObserved).toEqual(observed);
        const [firstLap, manual] = observed;
        if (!firstLap?.writePassComp || !manual) {
            throw new Error('Expected the completed Write lap and its landed manual edit.');
        }
        expect(firstLap.writePassComp.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(manual.points).toEqual(edit.pointsAfter(firstLap));
        expect(manual.writePassComp).toEqual(firstLap.writePassComp);
        const after = structuredClone(gainLane());
        expect(after.writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(2);
        expect(after.writePassComp?.passes).toEqual(expect.arrayContaining(firstLap.writePassComp.passes));
        expect(after.points).not.toEqual(manual.points);
        expect(after.points.find((point) => point.beat === 9)).toEqual(manual.points.find((point) => point.beat === 9));
        expect(rawGainLane()).toEqual(after);
        const transitions = [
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
