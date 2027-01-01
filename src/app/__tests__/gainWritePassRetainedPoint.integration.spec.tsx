import { getObjectId } from '@automerge/automerge';
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { getAutomationValueAtBeat, restoreAutomationSnapshot } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    reconcileSessionUndoForProject,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
} from '#/modules/Command/useCases';
import { captureDurableDocumentWitness } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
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

describe('retained Gain Write point through the normal Stop retry and session history', () => {
    beforeEach(setupGainWritePassFixture);
    afterEach(teardownGainWritePassFixture);

    it('consumes an unchanged retained point without adding history or stranding older mirrored edits', async () => {
        await act(async () => {
            restoreAutomationSnapshot({
                lanes: [
                    {
                        ...gainLane(),
                        points: [
                            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
                            { beat: 2, value: 0.4, curve: 'linear', tension: 0 },
                            { beat: 12, value: 0.2, curve: 'linear', tension: 0 },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
        });
        const legacy = structuredClone(gainLane());
        const laneObjectId = getObjectId(rawGainLane());
        expect(laneObjectId).toEqual(expect.any(String));
        resetHistory();
        await act(async () => {
            await executeAppAction({ type: 'setTrackPan', payload: { trackId: 'track', pan: 0.25, expectedPan: 0 } });
        });
        const olderEntryId = undoHistoryStore.value?.past.at(-1)?.id;
        expect(olderEntryId).toBeDefined();
        await recordFader(0.4, [[2, 0.4]], async () => {
            setCursorBeat(2);
            await executeAppAction({
                type: 'setAutomationLaneEnabled',
                payload: { laneId: legacy.id, enabled: false, expectedEnabled: true },
            });
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(getObjectId(rawGainLane())).toBe(laneObjectId);
        expect(gainLane()).toEqual({ ...legacy, enabled: false });
        expect(rawGainLane()).toEqual(gainLane());
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/held.*session/), 'error');
        const recordingsBeforeRetry = undoHistoryStore.value?.past.filter(
            (entry) => entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints'
        );
        expect(recordingsBeforeRetry).toHaveLength(0);
        await act(async () => {
            await executeAppAction({
                type: 'setAutomationLaneEnabled',
                payload: { laneId: legacy.id, enabled: true, expectedEnabled: false },
            });
        });
        const history = undoHistoryStore.value;
        if (!history) {
            throw new Error('Expected older history before retrying the retained Gain point.');
        }
        const olderEntryIds = history.past.map((entry) => entry.id);
        expect(olderEntryIds).toContain(olderEntryId);
        await act(async () => {
            await stopPlayback();
        });
        expect(transportStore.value?.isPlaying).toBe(false);
        expect(getObjectId(rawGainLane())).toBe(laneObjectId);
        expect(gainLane()).toEqual(legacy);
        expect(rawGainLane()).toEqual(legacy);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(olderEntryIds);
        stampSessionUndoWitness();
        await vi.waitFor(() => {
            const mirror = JSON.parse(sessionStorage.getItem('sourdaw-undo-session')!);
            expect(mirror.past).toHaveLength(olderEntryIds.length);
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
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(olderEntryIds);
        await recordFader(0.9, [
            [2, 0.7],
            [6, 0.9],
        ]);
        expect(gainLane().writePassComp?.passes.filter((pass) => pass.kind === 'recorded')).toHaveLength(1);
        expect(getAutomationValueAtBeat(legacy.id, 4)).toBeCloseTo(0.8, 8);
        expect(rawGainLane()).toEqual(gainLane());
    });
});
