import { change, clone, getObjectId } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { type DeviceOwnerIncarnation } from '#/utils/handlerContract';

import { type Device } from '../../../models/Track';
import { captureDeviceHistoryCommitValidation } from '../captureDeviceHistoryCommitValidation';

type Root = { tracks: { tracks: { id: string; devices: Device[] }[] } };

const target = { trackId: 'owner', deviceId: 'amp' };

function device(id: string, type: string): Device {
    return { id, type, name: id, bypassed: false, parameterValues: {} };
}

function rawRoot(): Root {
    const root = getCrdtDoc<Root>('root');
    if (!root) {
        throw new Error('Expected the project root');
    }
    return root;
}

function rawTrack(root: Root = rawRoot()) {
    const track = root.tracks.tracks.find(({ id }) => id === target.trackId);
    if (!track) {
        throw new Error('Expected the owner track');
    }
    return track;
}

function objectIdOf(value: object): string {
    const id = getObjectId(value);
    if (typeof id !== 'string') {
        throw new TypeError('Expected a document object');
    }
    return id;
}

function readAmpOwner(root: Root = rawRoot()): DeviceOwnerIncarnation {
    const track = rawTrack(root);
    const amp = track.devices.find(({ id }) => id === target.deviceId);
    if (!amp) {
        throw new Error('Expected the amp device');
    }
    return { trackObjectId: objectIdOf(track), deviceObjectId: objectIdOf(amp) };
}

function writeRoot(changeFn: (root: Root) => void): void {
    mutateCrdtDoc<Root>({ id: 'root', changeFn });
}

/** A prospective document that is never published, so the live root stays as captured. */
function candidate(changeFn: (root: Root) => void): Root {
    return change(clone(rawRoot()), changeFn);
}

function retypeAmp(type: string) {
    return (root: Root) => {
        const amp = rawTrack(root).devices.find(({ id }) => id === target.deviceId);
        if (!amp) {
            throw new Error('Expected the amp device');
        }
        amp.type = type;
    };
}

describe('captureDeviceHistoryCommitValidation patch-owner guards', () => {
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('device history patch owner');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        writeRoot((root) => {
            root.tracks = {
                tracks: [{ id: target.trackId, devices: [device('amp', 'grinder'), device('tone', 'builtin-eq')] }],
            };
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe('removal', () => {
        it('admits the captured Grinder but refuses the same owner objects retyped to a non-Grinder device', () => {
            const validation = captureDeviceHistoryCommitValidation({
                kind: 'remove',
                target,
                removed: readAmpOwner(),
            });
            const retyped = candidate(retypeAmp('builtin-eq'));

            expect(readAmpOwner(retyped)).toEqual(readAmpOwner());
            expect(validation?.beforeMutation?.(rawRoot())).toBeNull();
            expect(validation?.beforeMutation?.(retyped)).toBe('The Grinder being removed changed');
        });
    });

    describe('restoration', () => {
        function captureRestorationOfRemovedAmp() {
            const removed = readAmpOwner();
            writeRoot((root) => {
                const track = rawTrack(root);
                track.devices.splice(
                    track.devices.findIndex(({ id }) => id === target.deviceId),
                    1
                );
            });
            const rebind = vi.fn();
            const validation = captureDeviceHistoryCommitValidation({ kind: 'restore', target, removed, rebind });
            return { removed, rebind, validation };
        }

        function restoreAmpAs(type: string): Root {
            return candidate((root) => {
                rawTrack(root).devices.unshift(device('amp', type));
            });
        }

        it('rebinds history to the new owner a Grinder restoration creates', () => {
            const { removed, rebind, validation } = captureRestorationOfRemovedAmp();
            const restored = restoreAmpAs('grinder');

            expect(validation?.validateDocument(restored)).toBeNull();
            validation?.afterPublication?.();

            expect(rebind).toHaveBeenCalledExactlyOnceWith({
                ...target,
                previous: removed,
                current: readAmpOwner(restored),
            });
        });

        it('refuses a restoration whose new owner in the original slot is not a Grinder', () => {
            const { rebind, validation } = captureRestorationOfRemovedAmp();
            const restored = restoreAmpAs('builtin-eq');

            expect(validation?.validateDocument(restored)).toBe(
                'The recorded Grinder restoration did not create a new owner'
            );
            validation?.afterPublication?.();

            expect(rebind).not.toHaveBeenCalled();
        });
    });

    describe('reorder', () => {
        const before = { id: target.trackId, devices: [device('amp', 'grinder'), device('tone', 'builtin-eq')] };
        const after = { id: target.trackId, devices: [device('tone', 'builtin-eq'), device('amp', 'grinder')] };

        function captureReorder() {
            return captureDeviceHistoryCommitValidation({
                kind: 'reorder',
                before,
                after,
                rebind: vi.fn(),
                proof: 'required',
            });
        }

        it('captures the live Grinder owner of the recorded chain', () => {
            expect(captureReorder()).not.toBeNull();
        });

        it('captures nothing when the recorded track has no owner in the project', () => {
            writeRoot((root) => {
                rawTrack(root).id = 'elsewhere';
            });

            expect(captureReorder()).toBeNull();
        });

        it('captures nothing when the recorded Grinder is now a non-Grinder device', () => {
            writeRoot(retypeAmp('builtin-eq'));

            expect(captureReorder()).toBeNull();
        });
    });
});
