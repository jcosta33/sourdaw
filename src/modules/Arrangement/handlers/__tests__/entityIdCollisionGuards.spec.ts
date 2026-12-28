import { beforeEach, describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { defaultTrackState, type Track } from '../../stores/trackStore';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { handleAddClip } from '../clip/handleAddClip';
import { handleAddDevice } from '../device/handleAddDevice';
import { handleCreateFolder } from '../track/createFolder';
import { handleDuplicateTrack } from '../track/duplicateTrack';
import { handleAddTrack } from '../track/handleAddTrack';
import { handleCreateBus } from '../track/handleCreateBus';

function contextFor(action: AppAction, prefix: readonly AppAction[] = []) {
    return { actions: [...prefix, action], actionIndex: prefix.length };
}

function seed(tracks: readonly Track[]): void {
    setTrackStoreState({ ...defaultTrackState, tracks: [...tracks] });
}

const heldByDevice = 'held-by-device';
const heldByClip = 'held-by-clip';
const heldByMidiFx = 'held-by-midi-fx';
const heldByAlternative = 'held-by-alternative';
const heldByAlternativeClip = 'held-by-alternative-clip';
const heldByTrack = 'held-by-track';

function projectWithHeldIds(): Track {
    return TrackDummy.create({
        id: heldByTrack,
        kind: 'audio',
        devices: [{ id: heldByDevice, name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
        clips: [ClipDummy.create({ id: heldByClip, trackId: heldByTrack })],
        midiFx: [
            {
                id: heldByMidiFx,
                type: 'arp',
                name: 'Arp',
                bypassed: false,
                parameterValues: {},
            },
        ],
        activeAlternativeId: 'alt-active',
        alternatives: [
            { id: 'alt-active', name: 'Active', clips: [] },
            {
                id: heldByAlternative,
                name: 'Held',
                clips: [ClipDummy.create({ id: heldByAlternativeClip, trackId: heldByTrack })],
            },
        ],
    });
}

function addClipAction(id: string): Extract<AppAction, { type: 'addClip' }> {
    return {
        type: 'addClip',
        payload: { id, trackId: heldByTrack, startBeat: 0, endBeat: 4, name: 'Clip', type: 'audio' },
    };
}

function addDeviceAction(trackId: string, deviceId: string): Extract<AppAction, { type: 'addDevice' }> {
    return { type: 'addDevice', payload: { trackId, deviceType: 'builtin-eq', deviceId } };
}

function addTrackAction(
    payload: Partial<Extract<AppAction, { type: 'addTrack' }>['payload']>
): Extract<AppAction, { type: 'addTrack' }> {
    return {
        type: 'addTrack',
        payload: {
            id: 'track-new',
            name: 'New',
            kind: 'midi',
            initialAlternativeId: 'alt-new',
            initialDeviceId: 'device-new',
            ...payload,
        },
    };
}

function createBusAction(
    payload: Partial<Extract<AppAction, { type: 'createBus' }>['payload']>
): Extract<AppAction, { type: 'createBus' }> {
    return {
        type: 'createBus',
        payload: { name: 'Bus', busId: 'bus-new', initialAlternativeId: 'alt-bus', ...payload },
    };
}

function createFolderAction(
    payload: Partial<Extract<AppAction, { type: 'createFolder' }>['payload']>
): Extract<AppAction, { type: 'createFolder' }> {
    return {
        type: 'createFolder',
        payload: { name: 'Folder', folderTrackId: 'folder-new', ...payload },
    };
}

describe('project-wide entity id collision guards', () => {
    beforeEach(() => {
        seed([]);
    });

    it('refuses an addClip id held by a device and accepts an unused id', () => {
        seed([projectWithHeldIds()]);
        const colliding = addClipAction(heldByDevice);
        expect(handleAddClip.validate?.(colliding, contextFor(colliding))).toBe(false);
        const unused = addClipAction('clip-unused');
        expect(handleAddClip.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('sees a clip id another action introduced earlier in the same batch', () => {
        seed([TrackDummy.create({ id: heldByTrack, kind: 'audio' })]);
        const earlier = addDeviceAction(heldByTrack, 'device-introduced');
        const action = addClipAction('device-introduced');
        expect(handleAddClip.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('refuses an addDevice id held by a clip and accepts an unused id', () => {
        seed([projectWithHeldIds()]);
        const colliding = addDeviceAction(heldByTrack, heldByClip);
        expect(handleAddDevice.validate?.(colliding, contextFor(colliding))).toBe(false);
        const unused = addDeviceAction(heldByTrack, 'device-unused');
        expect(handleAddDevice.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('sees a device id another action introduced earlier in the same batch', () => {
        seed([projectWithHeldIds()]);
        const earlier = addClipAction('clip-introduced');
        const action = addDeviceAction(heldByTrack, 'clip-introduced');
        expect(handleAddDevice.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('refuses addTrack ids held by another entity kind and accepts unused ids', () => {
        seed([projectWithHeldIds()]);
        const trackIdHeldByDevice = addTrackAction({ id: heldByDevice });
        expect(handleAddTrack.validate?.(trackIdHeldByDevice, contextFor(trackIdHeldByDevice))).toBe(false);
        const alternativeHeldByTrack = addTrackAction({ initialAlternativeId: heldByAlternative });
        expect(handleAddTrack.validate?.(alternativeHeldByTrack, contextFor(alternativeHeldByTrack))).toBe(false);
        const deviceHeldByMidiFx = addTrackAction({ initialDeviceId: heldByMidiFx });
        expect(handleAddTrack.validate?.(deviceHeldByMidiFx, contextFor(deviceHeldByMidiFx))).toBe(false);
        const unused = addTrackAction({});
        expect(handleAddTrack.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('covers the bus id and initial alternative id through the shared add-track validator', () => {
        seed([projectWithHeldIds()]);
        const busIdHeldByDevice = createBusAction({ busId: heldByDevice });
        expect(handleCreateBus.validate?.(busIdHeldByDevice, contextFor(busIdHeldByDevice))).toBe(false);
        const alternativeHeldByAltClip = createBusAction({ initialAlternativeId: heldByAlternativeClip });
        expect(handleCreateBus.validate?.(alternativeHeldByAltClip, contextFor(alternativeHeldByAltClip))).toBe(false);
        const unused = createBusAction({});
        expect(handleCreateBus.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('refuses a createFolder id or alternative id held by another entity kind and accepts unused ids', () => {
        seed([projectWithHeldIds()]);
        const folderIdHeldByClip = createFolderAction({ folderTrackId: heldByClip });
        expect(handleCreateFolder.validate?.(folderIdHeldByClip, contextFor(folderIdHeldByClip))).toBe(false);
        const alternativeHeldByMidiFx = createFolderAction({ initialAlternativeId: heldByMidiFx });
        expect(handleCreateFolder.validate?.(alternativeHeldByMidiFx, contextFor(alternativeHeldByMidiFx))).toBe(false);
        const unused = createFolderAction({});
        expect(handleCreateFolder.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('refuses a duplicateTrack target id held by another entity kind and accepts an unused id', () => {
        seed([projectWithHeldIds()]);
        const colliding: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: heldByTrack, targetTrackId: heldByDevice },
        };
        expect(handleDuplicateTrack.validate?.(colliding, contextFor(colliding))).toBe(false);
        const unused: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: heldByTrack, targetTrackId: 'track-dup-unused' },
        };
        expect(handleDuplicateTrack.validate?.(unused, contextFor(unused))).toBe(true);
    });

    it('refuses addTrack when its own track, alternative and device ids repeat', () => {
        seed([]);
        const trackAndAlternative = addTrackAction({ id: 'same-id', initialAlternativeId: 'same-id' });
        expect(handleAddTrack.validate?.(trackAndAlternative, contextFor(trackAndAlternative))).toBe(false);
        const trackAndDevice = addTrackAction({ id: 'same-device-id', initialDeviceId: 'same-device-id' });
        expect(handleAddTrack.validate?.(trackAndDevice, contextFor(trackAndDevice))).toBe(false);
        const alternativeAndDevice = addTrackAction({
            initialAlternativeId: 'same-alt-device',
            initialDeviceId: 'same-alt-device',
        });
        expect(handleAddTrack.validate?.(alternativeAndDevice, contextFor(alternativeAndDevice))).toBe(false);
    });

    it('refuses createBus when its bus and alternative ids repeat', () => {
        seed([]);
        const action = createBusAction({ busId: 'same-bus-id', initialAlternativeId: 'same-bus-id' });
        expect(handleCreateBus.validate?.(action, contextFor(action))).toBe(false);
    });

    it('refuses createFolder when its folder and alternative ids repeat', () => {
        seed([]);
        const action = createFolderAction({
            folderTrackId: 'same-folder-id',
            initialAlternativeId: 'same-folder-id',
        });
        expect(handleCreateFolder.validate?.(action, contextFor(action))).toBe(false);
    });

    it('sees addTrack candidate ids introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: heldByTrack, kind: 'audio' })]);
        const earlier = addClipAction('track-new');
        const action = addTrackAction({});
        expect(handleAddTrack.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('sees createBus candidate ids introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: heldByTrack, kind: 'audio' })]);
        const earlier = addClipAction('bus-new');
        const action = createBusAction({});
        expect(handleCreateBus.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('sees createFolder candidate ids introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: heldByTrack, kind: 'audio' })]);
        const earlier = addClipAction('folder-new');
        const action = createFolderAction({});
        expect(handleCreateFolder.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('sees a duplicateTrack target id introduced by an earlier batch action', () => {
        seed([TrackDummy.create({ id: heldByTrack, kind: 'audio' })]);
        const earlier = addClipAction('track-dup-unused');
        const action: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: heldByTrack, targetTrackId: 'track-dup-unused' },
        };
        expect(handleDuplicateTrack.validate?.(action, contextFor(action, [earlier]))).toBe(false);
    });

    it('describes duplicateTrack after the prefix removes its destination track', () => {
        const source = TrackDummy.create({
            id: 'track-dup-source',
            kind: 'audio',
            activeAlternativeId: 'alt-track-dup-source',
            alternatives: [{ id: 'alt-track-dup-source', name: 'Alternative 1', clips: [] }],
        });
        const target = TrackDummy.create({
            id: 'track-dup-freed',
            kind: 'audio',
            activeAlternativeId: 'alt-track-dup-freed',
            alternatives: [{ id: 'alt-track-dup-freed', name: 'Alternative 1', clips: [] }],
        });
        seed([source, target]);
        const earlier: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: target.id },
        };
        const action: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: source.id, targetTrackId: target.id },
        };
        const context = contextFor(action, [earlier]);

        expect(handleDuplicateTrack.validate?.(action, context)).toBe(true);
        expect(handleDuplicateTrack.describe(action, context).inverseAction).not.toBeNull();
    });

    it('still refuses duplicateTrack with a live destination in context mode', () => {
        const source = TrackDummy.create({
            id: 'track-dup-source',
            kind: 'audio',
            activeAlternativeId: 'alt-track-dup-source',
            alternatives: [{ id: 'alt-track-dup-source', name: 'Alternative 1', clips: [] }],
        });
        const target = TrackDummy.create({
            id: 'track-dup-live',
            kind: 'audio',
            activeAlternativeId: 'alt-track-dup-live',
            alternatives: [{ id: 'alt-track-dup-live', name: 'Alternative 1', clips: [] }],
        });
        seed([source, target]);
        const action: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: source.id, targetTrackId: target.id },
        };
        const context = contextFor(action);

        expect(handleDuplicateTrack.validate?.(action, context)).toBe(false);
        expect(handleDuplicateTrack.describe(action, context).inverseAction).toBeNull();
    });

    it('describes duplicateTrack from a source created earlier in the batch', () => {
        seed([]);
        const earlier = addTrackAction({
            id: 'src-new',
            kind: 'audio',
            initialAlternativeId: 'alt-src-new',
            initialDeviceId: 'device-src-new',
        });
        const action: Extract<AppAction, { type: 'duplicateTrack' }> = {
            type: 'duplicateTrack',
            payload: { trackId: 'src-new', targetTrackId: 'target-new' },
        };
        const context = contextFor(action, [earlier]);

        expect(handleDuplicateTrack.validate?.(action, context)).toBe(true);
        expect(handleDuplicateTrack.describe(action, context).inverseAction).not.toBeNull();
    });

    it('lets addTrack validate and describe reuse a device id removed earlier in the batch', () => {
        seed([projectWithHeldIds()]);
        const earlier: Extract<AppAction, { type: 'removeDevice' }> = {
            type: 'removeDevice',
            payload: { deviceId: heldByDevice },
        };
        const action = addTrackAction({ initialDeviceId: heldByDevice });
        const context = contextFor(action, [earlier]);

        expect(handleAddTrack.validate?.(action, context)).toBe(true);
        expect(handleAddTrack.describe(action, context).inverseAction).not.toBeNull();
    });

    it('forwards the batch context from createBus describe to the add-track description', () => {
        seed([projectWithHeldIds()]);
        const earlier: Extract<AppAction, { type: 'removeClip' }> = {
            type: 'removeClip',
            payload: { clipId: heldByClip },
        };
        const action = createBusAction({ initialAlternativeId: heldByClip });
        const context = contextFor(action, [earlier]);

        expect(handleCreateBus.validate?.(action, context)).toBe(true);
        expect(handleCreateBus.describe(action, context).inverseAction).not.toBeNull();
    });

    it('reuses a track id removed earlier in the batch for addTrack', () => {
        seed([TrackDummy.create({ id: 'track-same', kind: 'audio' })]);
        const earlier: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'track-same' },
        };
        const action = addTrackAction({ id: 'track-same', name: 'Recreated', kind: 'audio' });
        const context = contextFor(action, [earlier]);

        expect(handleAddTrack.validate?.(action, context)).toBe(true);
        expect(handleAddTrack.describe(action, context).inverseAction).not.toBeNull();
    });

    it('reuses a folderTrackId removed earlier in the batch for createFolder', () => {
        seed([TrackDummy.create({ id: 'folder-reused', kind: 'folder' })]);
        const earlier: Extract<AppAction, { type: 'removeTrack' }> = {
            type: 'removeTrack',
            payload: { trackId: 'folder-reused' },
        };
        const action = createFolderAction({ folderTrackId: 'folder-reused' });
        const context = contextFor(action, [earlier]);

        expect(handleCreateFolder.validate?.(action, context)).toBe(true);
    });
});
