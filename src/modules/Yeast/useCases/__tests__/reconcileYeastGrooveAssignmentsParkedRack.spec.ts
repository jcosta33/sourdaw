import { change, from, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { getScopedGrooveConsumerId } from '#/modules/MIDI/useCases';

import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { YEAST_GROOVE_OWNER_ID } from '../getYeastGrooveAssignment';
import { reconcileYeastGrooveAssignments } from '../reconcileYeastGrooveAssignments';

// The reconcile reads every rack the real Yeast store holds and edits the real groove template
// store, so a rack the store fails to list shows up as a stripped assignment.
const FIRST_DEVICE_ID = 'device-a';
const SECOND_DEVICE_ID = 'device-b';
const GROOVE_CONSUMER_ID = getScopedGrooveConsumerId({ ownerId: YEAST_GROOVE_OWNER_ID, localId: 'parked-groove' });

type TestDocument = { yeast?: unknown };

function yeastTrack(trackId: string, deviceId: string): ReturnType<typeof createTrack> {
    const track = createTrack({ id: trackId, name: trackId, kind: 'midi' });
    track.devices.push({ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
    return track;
}

describe('reconcileYeastGrooveAssignments with a parked legacy rack', () => {
    let document: Doc<TestDocument>;

    beforeEach(() => {
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        yeastStore.hydrate();
        setActiveYeastDevice(null);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        trackStore.set(defaultTrackState);
        grooveTemplateStore.set(defaultGrooveTemplateState);
    });

    it('keeps the groove assignment of a processor on the legacy rack the first device adopts', () => {
        // A single-rack project file: its rack is parked under the legacy key and the project's first
        // Yeast device, which has no rack of its own, adopts it.
        trackStore.set({
            ...defaultTrackState,
            tracks: [yeastTrack('track-a', FIRST_DEVICE_ID), yeastTrack('track-b', SECOND_DEVICE_ID)],
            selectedTrackId: 'track-a',
        });
        document = change(document, (draft) => {
            draft.yeast = {
                schemaVersion: 1,
                processors: {
                    'parked-groove': {
                        deleted: false,
                        value: { id: 'parked-groove', type: 'groove', name: 'Parked groove', bypassed: false },
                    },
                },
            };
        });
        yeastStore.hydrate();
        const assignment = {
            consumerType: 'yeast-processor',
            consumerId: GROOVE_CONSUMER_ID,
            templateId: 'straight',
            amount: 0.5,
        } as const;
        grooveTemplateStore.set({ ...defaultGrooveTemplateState, assignments: [assignment] });

        const stripped = reconcileYeastGrooveAssignments();

        expect(stripped).toBe(false);
        expect(grooveTemplateStore.value?.assignments).toEqual([assignment]);
    });
});
