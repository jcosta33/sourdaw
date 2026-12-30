import { getObjectId } from '@automerge/automerge';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    gainLane,
    rawGainLane,
    recordFader,
    resetHistory,
    setupGainWritePassFixture,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

describe('Gain Write recording authority across lane and manual-edit boundaries', () => {
    beforeEach(setupGainWritePassFixture);
    afterEach(teardownGainWritePassFixture);

    it.each(['recreated', 'absent'] as const)(
        'holds original Write samples after its lane is %s and the track changes to Read',
        async (disposition) => {
            const originalObjectId = getObjectId(rawGainLane());
            expect(originalObjectId).toEqual(expect.any(String));
            let replacement: ReturnType<typeof gainLane> | undefined;
            let replacementObjectId: ReturnType<typeof getObjectId> | undefined;
            await recordFader(
                0.7,
                [
                    [2, 0.4],
                    [6, 0.7],
                ],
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
                    replacement = structuredClone(
                        automationStore.value?.lanes.find((lane) => lane.id === 'gain-ride')
                    );
                    const raw = getCrdtDoc<{ automation: AutomationStoreState }>('root');
                    const lane = raw?.automation.lanes.find((candidate) => candidate.id === 'gain-ride');
                    if (lane) {
                        replacementObjectId = getObjectId(lane);
                    }
                    resetHistory();
                    vi.mocked(notifyUser).mockClear();
                }
            );
            expect(Boolean(replacement)).toBe(disposition === 'recreated');
            expect(replacementObjectId).not.toBe(originalObjectId);
            expect(trackStore.value?.tracks.find((track) => track.id === 'track')?.automationMode).toBe('read');
            expect(transportStore.value?.isPlaying).toBe(false);
            expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/held.*session/), 'error');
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
        }
    );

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
        for (const expected of [manual, firstLap, before]) {
            await act(async () => {
                expect((await undo()).headConsumed).toBe(true);
            });
            expect(gainLane()).toEqual(expected);
            expect(rawGainLane()).toEqual(expected);
        }
        for (const expected of [firstLap, manual, after]) {
            await act(async () => {
                await redo();
            });
            expect(gainLane()).toEqual(expected);
            expect(rawGainLane()).toEqual(expected);
        }
    });
});
