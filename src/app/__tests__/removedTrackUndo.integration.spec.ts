import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { executeAppAction, executeAppActionBatch, executeUserAppAction, redo, undo } from '#/modules/Command/useCases';
import { sidechainStore } from '#/modules/Routing/stores';

import { registerCommandPorts } from '../registerCommandPorts';

import { bootWalkProject, reprojectFromDocument, teardownWalkProject } from './editUndoWalkBoot';

const keyTrackId = 'removed-undo-key';
const targetTrackId = 'removed-undo-target';
const targetDeviceId = 'removed-undo-compressor';

/** What a project load would show: the tracks and routes the document holds. */
function readProject() {
    reprojectFromDocument();
    return structuredClone({
        tracks: trackStore.value?.tracks ?? [],
        routes: sidechainStore.value?.routes ?? [],
    });
}

async function seedSidechainTarget() {
    await executeAppAction({ type: 'addTrack', payload: { id: keyTrackId, name: 'Key', kind: 'audio' } });
    await executeAppAction({ type: 'addTrack', payload: { id: targetTrackId, name: 'Bass', kind: 'midi' } });
    await executeAppAction({
        type: 'addClip',
        payload: {
            id: 'removed-undo-clip',
            trackId: targetTrackId,
            startBeat: 0,
            endBeat: 4,
            name: 'Riff',
            type: 'midi',
        },
    });
    await executeAppAction({
        type: 'addDevice',
        payload: { trackId: targetTrackId, deviceId: targetDeviceId, deviceType: 'builtin-sidechain-compressor' },
    });
    await executeAppAction({
        type: 'addSidechainRoute',
        payload: { sourceTrackId: keyTrackId, targetTrackId, targetDeviceId, routeId: 'removed-undo-route' },
    });

    const seeded = readProject();
    const target = seeded.tracks.find((track) => track.id === targetTrackId);
    expect(target?.clips.map((clip) => clip.id)).toEqual(['removed-undo-clip']);
    expect(target?.devices.map((device) => device.id)).toContain(targetDeviceId);
    expect(seeded.routes.map((route) => route.id)).toEqual(['removed-undo-route']);
    return seeded;
}

async function seedEqualizers() {
    await executeAppAction({ type: 'addTrack', payload: { id: targetTrackId, name: 'Bass', kind: 'audio' } });
    for (const [deviceId, frequency] of [
        ['removed-undo-first-eq', 700],
        ['removed-undo-second-eq', 2400],
    ] as const) {
        await executeAppAction({
            type: 'addDevice',
            payload: { trackId: targetTrackId, deviceId, deviceType: 'builtin-eq' },
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId, paramId: 'eq-mid-freq', value: frequency },
        });
    }

    const seeded = readProject();
    const target = seeded.tracks.find((track) => track.id === targetTrackId);
    expect(target?.devices.map((device) => [device.id, device.parameterValues['eq-mid-freq']])).toEqual([
        ['removed-undo-first-eq', 700],
        ['removed-undo-second-eq', 2400],
    ]);
    return seeded;
}

describe('undo of a removal that takes a sidechain target with it', () => {
    beforeEach(() => {
        bootWalkProject();
        // The walk boot answers device versions with a neutral stand-in. The subject is the shipped lookup.
        registerCommandPorts();
    });

    afterEach(() => {
        teardownWalkProject();
        vi.unstubAllGlobals();
    });

    it('restores the deleted track with its route, undoes the step before it, and redoes both', async () => {
        const seeded = await seedSidechainTarget();
        await executeAppAction({ type: 'renameTrack', payload: { trackId: keyTrackId, name: 'Trigger' } });
        const renamed = readProject();

        await executeUserAppAction({ type: 'removeTrack', payload: { trackId: targetTrackId } });
        const removed = readProject();
        expect(removed.tracks.map((track) => track.id)).not.toContain(targetTrackId);
        expect(removed.routes).toEqual([]);

        await undo();
        expect(readProject()).toEqual(renamed);

        await undo();
        expect(readProject()).toEqual(seeded);

        await redo();
        expect(readProject()).toEqual(renamed);

        await redo();
        expect(readProject()).toEqual(removed);

        await undo();
        expect(readProject()).toEqual(renamed);
    });

    it('restores every track and route after all tracks are removed', async () => {
        const seeded = await seedSidechainTarget();

        await executeUserAppAction({ type: 'removeAllTracks' });
        const removed = readProject();
        expect(removed.tracks.map((track) => track.kind)).toEqual(['master']);
        expect(removed.routes).toEqual([]);

        await undo();
        expect(readProject()).toEqual(seeded);

        await redo();
        expect(readProject()).toEqual(removed);
    });

    it('restores one removed EQ while preserving the other EQ and replays the removal', async () => {
        const seeded = await seedEqualizers();

        await executeUserAppAction({ type: 'removeDevice', payload: { deviceId: 'removed-undo-first-eq' } });
        const removed = readProject();
        expect(removed.tracks.find((track) => track.id === targetTrackId)?.devices.map((device) => device.id)).toEqual([
            'removed-undo-second-eq',
        ]);

        await undo();
        expect(readProject()).toEqual(seeded);

        await redo();
        expect(readProject()).toEqual(removed);
    });

    it('restores both EQs removed in one batch, preserves preceding history, and replays the group', async () => {
        const seeded = await seedEqualizers();
        await executeAppAction({ type: 'renameTrack', payload: { trackId: targetTrackId, name: 'Renamed bass' } });
        const renamed = readProject();

        const result = await executeAppActionBatch(
            [
                { type: 'removeDevice', payload: { deviceId: 'removed-undo-first-eq' } },
                { type: 'removeDevice', payload: { deviceId: 'removed-undo-second-eq' } },
            ],
            { groupId: 'remove-both-stock-eqs' }
        );
        expect(result.status).toBe('committed');
        const removed = readProject();
        expect(removed.tracks.find((track) => track.id === targetTrackId)?.devices).toEqual([]);

        await undo();
        expect(readProject()).toEqual(renamed);

        await undo();
        expect(readProject()).toEqual(seeded);

        await redo();
        expect(readProject()).toEqual(renamed);

        await redo();
        expect(readProject()).toEqual(removed);

        await undo();
        expect(readProject()).toEqual(renamed);
    });
});
