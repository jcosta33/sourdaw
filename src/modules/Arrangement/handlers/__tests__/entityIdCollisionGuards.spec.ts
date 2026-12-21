import { beforeEach, describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { defaultTrackState, type Track } from '../../stores/trackStore';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';
import { handleAddClip } from '../clip/handleAddClip';
import { handleAddDevice } from '../device/handleAddDevice';
import { handleCreateFolder } from '../track/createFolder';
import { handleCreateBus } from '../track/handleCreateBus';
import { handleDuplicateTrack } from '../track/duplicateTrack';
import { handleAddTrack } from '../track/handleAddTrack';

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
});
