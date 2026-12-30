import { getObjectId } from '@automerge/automerge';
import { act } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { cacheAudioBuffer, getCachedAudioBuffer, renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat, insertAutomationLanePoints } from '#/modules/Automation/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc, inspectCurrentAgentProjectRepairState } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';
import { registerSupportingServicePorts } from '../registerSupportingServicePorts';

import {
    gainLane,
    rawGainLane,
    recordFader,
    resetHistory,
    setupGainWritePassFixture,
    swipeFirstPass,
    teardownGainWritePassFixture,
} from './gainWritePassCompFixture';

vi.mock('#/modules/AudioEngine/useCases', async (original) => {
    const actual = await original<typeof import('#/modules/AudioEngine/useCases')>();
    return { ...actual, renderTrackSubgraphOffline: vi.fn(actual.renderTrackSubgraphOffline) };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Lane = ReturnType<typeof gainLane>;
type Tracks = NonNullable<typeof trackStore.value>['tracks'];

function curve(points: Lane['points']) {
    return points.map(({ id: _id, ...point }) => point);
}

function pointIds(lane: Lane): Set<string> {
    const evidence = lane.writePassComp?.editPoints ?? [];
    const sources = lane.writePassComp?.passes.flatMap((pass) => pass.points) ?? [];
    const ids = [...lane.points, ...evidence, ...sources].map((point) => point.id);
    return new Set(ids.filter((id) => id !== undefined));
}

function copiedLane(trackId: string): Lane {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.trackId === trackId);
    if (!lane) {
        throw new Error('Expected the bounced Gain lane.');
    }
    return lane;
}

function rawCopiedLane(trackId: string) {
    return getCrdtDoc<{ automation: AutomationStoreState }>('root')?.automation.lanes.find(
        (lane) => lane.trackId === trackId
    );
}

function copiedLaneObjectId(trackId: string): string {
    const lane = rawCopiedLane(trackId);
    const id = lane && getObjectId(lane);
    if (typeof id !== 'string') {
        throw new TypeError('Expected the raw copied lane identity.');
    }
    return id;
}

function rawTracks(): Tracks {
    const tracks = getCrdtDoc<{ tracks: { tracks: Tracks } }>('root')?.tracks.tracks;
    if (!tracks) {
        throw new Error('Expected the raw Bounce tracks.');
    }
    return structuredClone(tracks);
}

function expectValidProjectIdentity(): void {
    const document = getCrdtDoc('root');
    if (!document) {
        throw new Error('Expected the full Bounce project.');
    }
    expect(inspectCurrentAgentProjectRepairState()).toBeNull();
    expect(captureAgentProjectInspectionState({ projectDocument: document, targetIds: [] })).toMatchObject({
        projectInvariantsValid: true,
        audioGraphValid: true,
    });
}

describe('recorded Gain comp copied by the production keep-live Bounce action', () => {
    beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        setupGainWritePassFixture();
        registerSupportingServicePorts();
        vi.stubGlobal('AudioBuffer', MockAudioBuffer);
    });
    afterEach(teardownGainWritePassFixture);

    it('keeps independent copied sources and live identities through comp choice and Bounce undo/redo', async () => {
        await recordFader(0.4);
        await recordFader(0.7);
        await swipeFirstPass();
        const pcm = MockAudioBuffer.create(1, 144_000, 48_000);
        pcm.getChannelData(0).fill(0.25);
        cacheAudioBuffer({ buffer: pcm, bufferId: 'gain-bounce-source' });
        await act(async () => {
            await executeAppAction({ type: 'createBus', payload: { name: 'Gain return', busId: 'gain-return' } });
            await executeAppAction({
                type: 'addSend',
                payload: { trackId: 'track', busId: 'gain-return', level: 0.5, preFader: true },
            });
            await executeAppAction({
                type: 'addClip',
                payload: {
                    id: 'gain-source-clip',
                    trackId: 'track',
                    startBeat: 2,
                    endBeat: 8,
                    name: 'Synthetic unit signal',
                    type: 'audio',
                    audioBufferId: 'gain-bounce-source',
                },
            });
        });
        flushAutomergeStorageWrites();
        const source = structuredClone(gainLane());
        const sourceComp = source.writePassComp;
        if (!sourceComp) {
            throw new Error('Expected retained Gain sources before Bounce.');
        }
        expectValidProjectIdentity();
        const tracksBefore = structuredClone(trackStore.value!.tracks);
        expect(rawTracks()).toEqual(tracksBefore);
        resetHistory();
        vi.mocked(renderTrackSubgraphOffline).mockResolvedValueOnce(pcm);

        await act(async () => {
            await executeAppAction({ type: 'bounceToNewTrack', payload: { trackId: 'track' } });
        });
        flushAutomergeStorageWrites();
        expect(renderTrackSubgraphOffline).toHaveBeenCalledWith(
            expect.objectContaining({ targetTrackId: 'track', targetMixer: 'keepLive', includeSends: false })
        );
        const bounced = trackStore.value?.tracks.find((track) => track.name === 'Gain Comp (bounce)');
        if (!bounced) {
            throw new Error('Expected the real Bounce action to publish the new track.');
        }
        const tracksAfter = structuredClone(trackStore.value!.tracks);
        expect(rawTracks()).toEqual(tracksAfter);
        expect(tracksAfter.find((track) => track.id === 'track')?.clips).toEqual(
            tracksBefore.find((track) => track.id === 'track')?.clips.map((clip) => ({ ...clip, muted: true }))
        );
        expect(bounced.clips).toHaveLength(1);
        const copy = structuredClone(copiedLane(bounced.id));
        const copyObjectId = copiedLaneObjectId(bounced.id);
        const copyComp = copy.writePassComp;
        if (!copyComp) {
            throw new Error('Expected the copied Gain sources.');
        }
        expectValidProjectIdentity();
        expect(gainLane()).toEqual(source);
        expect(rawGainLane()).toEqual(source);
        expect(rawCopiedLane(bounced.id)).toEqual(copy);
        expect(curve(copy.points)).toEqual(curve(source.points));
        const sourceIds = pointIds(source);
        const copyIds = pointIds(copy);
        expect(copyIds.size).toBe(sourceIds.size);
        expect([...copyIds].every((id) => !sourceIds.has(id))).toBe(true);
        expect(copy.points.map((point) => point.id !== undefined)).toEqual(
            source.points.map((point) => point.id !== undefined)
        );
        expect(copyComp.editId).not.toBe(sourceComp.editId);
        const passIds = new Map(sourceComp.passes.map((pass, index) => [pass.id, copyComp.passes[index]?.id]));
        expect(copyComp.passes).toHaveLength(sourceComp.passes.length);
        const hasFreshPassIds = copyComp.passes.every(
            (pass) => !sourceComp.passes.some((original) => original.id === pass.id)
        );
        expect(hasFreshPassIds).toBe(true);
        expect(copyComp.selection).toEqual(
            sourceComp.selection.map((region) => ({ ...region, passId: passIds.get(region.passId) }))
        );
        expect(curve(copyComp.editPoints)).toEqual(curve(sourceComp.editPoints));
        expect(copy.points).toEqual(expect.arrayContaining(copyComp.editPoints));
        expect(copyComp.passes.map((pass) => ({ ...pass, id: '', points: curve(pass.points) }))).toEqual(
            sourceComp.passes.map((pass) => ({ ...pass, id: '', points: curve(pass.points) }))
        );
        expect([3, 5, 7].map((beat) => getAutomationValueAtBeat(copy.id, beat))).toEqual(
            [3, 5, 7].map((beat) => getAutomationValueAtBeat(source.id, beat))
        );
        const bouncedBuffer = getCachedAudioBuffer({ bufferId: bounced.clips[0]!.audioBufferId! });
        expect(bouncedBuffer?.getChannelData(0)[48_000]).toBe(0.25);
        const latest = copyComp.passes.findLast((pass) => pass.kind === 'recorded');
        if (!latest) {
            throw new Error('Expected the latest copied recording.');
        }
        await act(async () => {
            await insertAutomationLanePoints(copiedLane(bounced.id), {
                kind: 'recorded-pass-region',
                passId: latest.id,
                startBeat: latest.startBeat,
                endBeat: latest.endBeat,
            });
        });
        expect(getAutomationValueAtBeat(copy.id, 5)).toBeCloseTo(0.7, 8);
        expect(getAutomationValueAtBeat(source.id, 5)).toBeCloseTo(0.4, 8);
        expect(gainLane()).toEqual(source);
        const selectedCopy = structuredClone(copiedLane(bounced.id));
        expect(rawCopiedLane(bounced.id)).toEqual(selectedCopy);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(copiedLane(bounced.id)).toEqual(copy);
        expect(rawCopiedLane(bounced.id)).toEqual(copy);
        const onCompCommitted = vi.fn();
        await act(async () => {
            await redo({ onCommitted: onCompCommitted });
        });
        expect(onCompCommitted).toHaveBeenCalledOnce();
        expect(copiedLane(bounced.id)).toEqual(selectedCopy);
        expect(rawCopiedLane(bounced.id)).toEqual(selectedCopy);
        expect(copiedLaneObjectId(bounced.id)).toBe(copyObjectId);
        expect(gainLane()).toEqual(source);
        expect(rawGainLane()).toEqual(source);
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(copiedLane(bounced.id)).toEqual(copy);
        expect(rawCopiedLane(bounced.id)).toEqual(copy);
        expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({ kind: 'callback', label: 'Bounce Track' });
        await act(async () => {
            expect((await undo()).headConsumed).toBe(true);
        });
        expect(automationStore.value?.lanes.some((lane) => lane.trackId === bounced.id)).toBe(false);
        expect(trackStore.value!.tracks).toEqual(tracksBefore);
        expect(gainLane()).toEqual(source);
        flushAutomergeStorageWrites();
        expect(rawCopiedLane(bounced.id)).toBeUndefined();
        expect(rawTracks()).toEqual(tracksBefore);
        expectValidProjectIdentity();
        await act(async () => {
            await redo();
        });
        expect(copiedLane(bounced.id)).toEqual(copy);
        expect(trackStore.value!.tracks).toEqual(tracksAfter);
        flushAutomergeStorageWrites();
        expect(rawCopiedLane(bounced.id)).toEqual(copy);
        expect(rawTracks()).toEqual(tracksAfter);
        expect(copiedLaneObjectId(bounced.id)).not.toBe(copyObjectId);
        const history = undoHistoryStore.value;
        const futureEntry = history?.future[0];
        if (!history || !futureEntry) {
            throw new Error('Expected the pending comp replay after Bounce restored its copied lane.');
        }
        const futureEntryId = futureEntry.id;
        const pastLength = history.past.length;
        expect(futureEntryId).toBeDefined();
        const onStaleCommitted = vi.fn();
        vi.mocked(notifyUser).mockClear();
        await act(async () => {
            await redo({ onCommitted: onStaleCommitted });
        });
        expect(notifyUser).toHaveBeenCalledWith(
            'Cannot redo "Comp gain automation pass": project state has changed',
            'warning'
        );
        expect(onStaleCommitted).not.toHaveBeenCalled();
        expect(undoHistoryStore.value?.future[0]?.id).toBe(futureEntryId);
        expect(undoHistoryStore.value?.past).toHaveLength(pastLength);
        expect(copiedLane(bounced.id)).toEqual(copy);
        expect(rawCopiedLane(bounced.id)).toEqual(copy);
        expect(getAutomationValueAtBeat(copy.id, 5)).toBeCloseTo(0.4, 8);
        expect(gainLane()).toEqual(source);
        expect(rawGainLane()).toEqual(source);
        expect(trackStore.value!.tracks).toEqual(tracksAfter);
        expect(rawTracks()).toEqual(tracksAfter);
        expectValidProjectIdentity();
    });
});
