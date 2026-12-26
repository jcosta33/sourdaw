import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import {
    getDeviceContractVersionForCommand,
    setArrangementEventBus,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { AppActionConflictError } from '../../../errors/AppActionExecutionError';
import { clearHandlerRegistry } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { setActionHistoryMetadataPort } from '../../actionHistoryMetadataPort';
import { clearUndoHistory } from '../../clearUndoHistory';
import { commandDeviceVersionsPort } from '../../commandDeviceVersionsPort';
import { createExecutionCommandEnvelope } from '../../createExecutionCommandEnvelope';
import { executeAppAction } from '../../executeAppAction';
import { executeVersionedCommandEnvelope } from '../../executeVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../../serializeVersionedCommandEnvelope';
import { registerProductionCommandHandlers } from '../../registerProductionCommandHandlers';
import { resetActionReplayAuthority } from '../../resetActionReplayAuthority';
import { playMacro } from '../playback';
import { startMacroRecording } from '../recording/startMacroRecording';
import { stopMacroRecording } from '../recording/stopMacroRecording';

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
});

// Each clip-creating action mints a fresh clip id when replayed. Every later
// step in the macro that names a recorded created clip id must remap to the
// newly minted id so replay operates on its own clips and leaves the originally
// recorded clips untouched.

registerKernelPorts();

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function trackClips(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.clips ?? [];
}

function findClip(trackId: string, clipId: string) {
    return trackClips(trackId).find((clip) => clip.id === clipId);
}

describe('playMacro over recorded created clip ids', () => {
    let unsubscribeFromNotifications: () => void = () => undefined;
    let trackId = '';

    beforeEach(async () => {
        Container.clear();
        const notificationEventBus = createEventBus<NotificationEvents>();
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', () => undefined);
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip id replay integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setTrackStoreState(structuredClone(defaultTrackState));

        await executeAppAction({ type: 'addTrack', payload: { kind: 'midi', name: 'Synth' } });
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('expected setup to create a MIDI track');
        }
        trackId = track.id;
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        localStorage.removeItem('sourdaw:macros');
    });

    it('authenticates exact old and current Bacteria Add envelopes and refuses a stale descriptor', async () => {
        commandDeviceVersionsPort.setDeviceTypeResolver(() => ({}));
        commandDeviceVersionsPort.setResolver(getDeviceContractVersionForCommand);
        const oldAction = {
            type: 'addDevice',
            payload: { trackId, deviceType: 'bacteria', deviceId: 'envelope-old' },
        } as const;
        const newAction = {
            type: 'addDevice',
            payload: {
                trackId,
                deviceType: 'bacteria',
                deviceId: 'envelope-new',
                initialBacteriaLinearCrossoverRevision: 2,
            },
        } as const;
        const stale = createExecutionCommandEnvelope({ action: oldAction, expectedEffect: 'Add Bacteria' }).envelope;
        expect(stale.availableDeviceVersions.bacteria).toBe(getDeviceContractVersionForCommand('bacteria'));
        expect(stale.availableDeviceVersions.bacteria).toMatch(/^descriptor-v1:/);
        const staleVersions = Object.fromEntries(
            Object.keys(stale.availableDeviceVersions).map((key) => [key, 'stale-descriptor'])
        );
        await expect(
            executeVersionedCommandEnvelope(
                serializeVersionedCommandEnvelope({
                    ...stale,
                    availableDeviceVersions: staleVersions,
                })
            )
        ).rejects.toBeInstanceOf(AppActionConflictError);
        expect(
            trackStore.value?.tracks
                .find((track) => track.id === trackId)
                ?.devices.some((device) => device.id === 'envelope-old')
        ).toBe(false);

        for (const action of [oldAction, newAction]) {
            const command = createExecutionCommandEnvelope({ action, expectedEffect: 'Add Bacteria' });
            const before = structuredClone(command.envelope.arguments);
            await executeVersionedCommandEnvelope(serializeVersionedCommandEnvelope(command.envelope));
            expect(command.envelope.arguments).toEqual(before);
        }
        const devices = trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [];
        expect(devices.find((device) => device.id === 'envelope-old')).toBeDefined();
        expect(devices.find((device) => device.id === 'envelope-old')?.parameterValues).not.toHaveProperty(
            'linearCrossoverRevision'
        );
        expect(devices.find((device) => device.id === 'envelope-new')?.parameterValues.linearCrossoverRevision).toBe(2);
    });

    it('plays old and current recorded Bacteria additions without changing their revisions', async () => {
        macroStore.set({
            macros: [
                {
                    id: 'old-bacteria',
                    name: 'Old Bacteria',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'addDevice',
                            payload: { trackId, deviceType: 'bacteria', deviceId: 'old-bacteria-device' },
                        },
                    ],
                },
                {
                    id: 'new-bacteria',
                    name: 'New Bacteria',
                    createdAt: 0,
                    actions: [
                        {
                            type: 'addDevice',
                            payload: {
                                trackId,
                                deviceType: 'bacteria',
                                deviceId: 'new-bacteria-device',
                                initialBacteriaLinearCrossoverRevision: 2,
                            },
                        },
                    ],
                },
            ],
            recording: false,
            currentRecording: [],
        });

        await playMacro('old-bacteria');
        await playMacro('new-bacteria');
        const devices = trackStore.value?.tracks.find((track) => track.id === trackId)?.devices ?? [];
        expect(devices.find((device) => device.id === 'old-bacteria-device')).toBeDefined();
        expect(devices.find((device) => device.id === 'old-bacteria-device')?.parameterValues).not.toHaveProperty(
            'linearCrossoverRevision'
        );
        expect(
            devices.find((device) => device.id === 'new-bacteria-device')?.parameterValues.linearCrossoverRevision
        ).toBe(2);
    });

    it('remaps duplicateClipAt targetClipId onto a later moveClip while leaving the recorded copy untouched', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Source', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const sourceClip = trackClips(trackId)[0];
        if (!sourceClip) {
            throw new Error('expected setup to create a source clip');
        }

        startMacroRecording();
        await executeAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: sourceClip.id, destinationTrackId: trackId, startBeat: 8 },
        });
        const recordedCopy = trackClips(trackId).find((clip) => clip.id !== sourceClip.id);
        if (!recordedCopy) {
            throw new Error('expected duplicateClipAt to create a copy clip');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 12 },
        });
        stopMacroRecording('Duplicate then move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        // Move the recorded copy aside so replay can be distinguished from touching it.
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 20 },
        });

        await playMacro(macro.id);

        const replayedCopy = trackClips(trackId).find(
            (clip) => clip.id !== sourceClip.id && clip.id !== recordedCopy.id
        );
        expect(replayedCopy).toBeDefined();
        expect(replayedCopy?.startBeat).toBe(12);
        expect(findClip(trackId, recordedCopy.id)?.startBeat).toBe(20);
    });

    it('remaps createPatternInstance targetClipId onto a later moveClip while leaving the recorded instance untouched', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Pattern', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const sourceClip = trackClips(trackId)[0];
        if (!sourceClip) {
            throw new Error('expected setup to create a source clip');
        }

        startMacroRecording();
        await executeAppAction({
            type: 'createPatternInstance',
            payload: { sourceClipId: sourceClip.id, targetTrackId: trackId, startBeat: 8 },
        });
        const recordedInstance = trackClips(trackId).find((clip) => clip.id !== sourceClip.id);
        if (!recordedInstance) {
            throw new Error('expected createPatternInstance to create an instance clip');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedInstance.id, trackId, startBeat: 16 },
        });
        stopMacroRecording('Instance then move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedInstance.id, trackId, startBeat: 24 },
        });

        await playMacro(macro.id);

        const replayedInstance = trackClips(trackId).find(
            (clip) => clip.id !== sourceClip.id && clip.id !== recordedInstance.id
        );
        expect(replayedInstance).toBeDefined();
        expect(replayedInstance?.startBeat).toBe(16);
        expect(findClip(trackId, recordedInstance.id)?.startBeat).toBe(24);
    });

    it('remaps chained addClip -> duplicateClipAt -> moveClip onto the freshly created clips', async () => {
        startMacroRecording();
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Seed', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const recordedSeed = trackClips(trackId)[0];
        if (!recordedSeed) {
            throw new Error('expected addClip to create a seed clip');
        }
        await executeAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: recordedSeed.id, destinationTrackId: trackId, startBeat: 8 },
        });
        const recordedCopy = trackClips(trackId).find((clip) => clip.id !== recordedSeed.id);
        if (!recordedCopy) {
            throw new Error('expected duplicateClipAt to create a copy clip');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 16 },
        });
        stopMacroRecording('Add, duplicate, move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        // Rename the recorded seed and move the recorded copy so any leak back
        // onto the recorded ids is immediately visible.
        await executeAppAction({
            type: 'renameClip',
            payload: { clipId: recordedSeed.id, name: 'Recorded seed' },
        });
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 28 },
        });

        await playMacro(macro.id);

        const freshClips = trackClips(trackId).filter(
            (clip) => clip.id !== recordedSeed.id && clip.id !== recordedCopy.id
        );
        expect(freshClips).toHaveLength(2);
        const replayedSeed = freshClips.find((clip) => clip.startBeat === 0);
        const replayedCopy = freshClips.find((clip) => clip.id !== replayedSeed?.id);
        expect(replayedSeed).toBeDefined();
        expect(replayedSeed?.name).toBe('Seed');
        expect(replayedCopy).toBeDefined();
        expect(replayedCopy?.startBeat).toBe(16);
        expect(replayedCopy?.name).toBe('Seed (copy 2)');
        expect(findClip(trackId, recordedSeed.id)?.name).toBe('Recorded seed');
        expect(findClip(trackId, recordedCopy.id)?.startBeat).toBe(28);
    });

    it('remaps duplicateClipAt targetClipId inside moveClips while leaving the recorded copy untouched', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Source', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const sourceClip = trackClips(trackId)[0];
        if (!sourceClip) {
            throw new Error('expected setup to create a source clip');
        }

        startMacroRecording();
        await executeAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: sourceClip.id, destinationTrackId: trackId, startBeat: 8 },
        });
        const recordedCopy = trackClips(trackId).find((clip) => clip.id !== sourceClip.id);
        if (!recordedCopy) {
            throw new Error('expected duplicateClipAt to create a copy clip');
        }
        await executeAppAction({
            type: 'moveClips',
            payload: {
                moves: [{ clipId: recordedCopy.id, trackId, startBeat: 12 }],
                ripple: false,
            },
        });
        stopMacroRecording('Duplicate then moveClips');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 20 },
        });

        await playMacro(macro.id);

        const replayedCopy = trackClips(trackId).find(
            (clip) => clip.id !== sourceClip.id && clip.id !== recordedCopy.id
        );
        expect(replayedCopy).toBeDefined();
        expect(replayedCopy?.startBeat).toBe(12);
        expect(findClip(trackId, recordedCopy.id)?.startBeat).toBe(20);
    });

    it('remaps repeated replays of duplicateClipAt -> moveClip onto distinct fresh copies', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Source', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const sourceClip = trackClips(trackId)[0];
        if (!sourceClip) {
            throw new Error('expected setup to create a source clip');
        }

        startMacroRecording();
        await executeAppAction({
            type: 'duplicateClipAt',
            payload: { clipId: sourceClip.id, destinationTrackId: trackId, startBeat: 8 },
        });
        const recordedCopy = trackClips(trackId).find((clip) => clip.id !== sourceClip.id);
        if (!recordedCopy) {
            throw new Error('expected duplicateClipAt to create a copy clip');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 12 },
        });
        stopMacroRecording('Repeated duplicate then move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedCopy.id, trackId, startBeat: 20 },
        });

        await playMacro(macro.id);
        const firstReplayedCopy = trackClips(trackId).find(
            (clip) => clip.id !== sourceClip.id && clip.id !== recordedCopy.id
        );
        if (!firstReplayedCopy) {
            throw new Error('expected first replay to create a copy clip');
        }
        expect(firstReplayedCopy.startBeat).toBe(12);

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: firstReplayedCopy.id, trackId, startBeat: 28 },
        });

        await playMacro(macro.id);
        const secondReplayedCopy = trackClips(trackId).find(
            (clip) => clip.id !== sourceClip.id && clip.id !== recordedCopy.id && clip.id !== firstReplayedCopy.id
        );
        expect(secondReplayedCopy).toBeDefined();
        expect(secondReplayedCopy?.startBeat).toBe(12);
        expect(findClip(trackId, firstReplayedCopy.id)?.startBeat).toBe(28);
        expect(findClip(trackId, recordedCopy.id)?.startBeat).toBe(20);
    });

    it('remaps splitClip rightClipId and resets stale split note plan while recorded split clips remain', async () => {
        startMacroRecording();
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'SplitSource', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const recordedLeft = trackClips(trackId)[0];
        if (!recordedLeft) {
            throw new Error('expected addClip to create a clip');
        }
        await executeAppAction({
            type: 'addNotes',
            payload: {
                clipId: recordedLeft.id,
                notes: [{ pitch: 60, startBeat: 0, duration: 4, velocity: 100 }],
            },
        });
        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: recordedLeft.id, beat: 2 },
        });
        const recordedRight = trackClips(trackId).find((clip) => clip.id !== recordedLeft.id);
        if (!recordedRight) {
            throw new Error('expected splitClip to create a right half');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedRight.id, trackId, startBeat: 12 },
        });
        stopMacroRecording('Add, addNotes, split, move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        // Move the recorded right half aside so any leak back onto the recorded id is visible.
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedRight.id, trackId, startBeat: 24 },
        });

        await playMacro(macro.id);

        const freshClips = trackClips(trackId).filter(
            (clip) => clip.id !== recordedLeft.id && clip.id !== recordedRight.id
        );
        expect(freshClips).toHaveLength(2);
        const replayedLeft = freshClips.find((clip) => clip.startBeat === 0 && clip.endBeat === 2);
        const replayedRight = freshClips.find((clip) => clip.id !== replayedLeft?.id);
        expect(replayedLeft).toBeDefined();
        expect(replayedRight).toBeDefined();
        expect(replayedRight?.startBeat).toBe(12);
        expect(replayedRight?.endBeat).toBe(14);
        expect(findClip(trackId, recordedRight.id)?.startBeat).toBe(24);
    });

    it('remaps glueClips targetClipId onto a later moveClip while leaving the recorded glued clip untouched', async () => {
        startMacroRecording();
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Part A', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const recordedA = trackClips(trackId)[0];
        if (!recordedA) {
            throw new Error('expected addClip to create Part A');
        }
        await executeAppAction({
            type: 'addClip',
            payload: { trackId, name: 'Part B', type: 'midi', startBeat: 4, endBeat: 8 },
        });
        const recordedB = trackClips(trackId).find((clip) => clip.id !== recordedA.id);
        if (!recordedB) {
            throw new Error('expected addClip to create Part B');
        }
        await executeAppAction({
            type: 'glueClips',
            payload: { clipIds: [recordedA.id, recordedB.id] },
        });
        const recordedGlued = trackClips(trackId)[0];
        if (!recordedGlued) {
            throw new Error('expected glueClips to produce a glued clip');
        }
        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedGlued.id, trackId, startBeat: 16 },
        });
        stopMacroRecording('Add, add, glue, move');

        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('expected the recording to store a macro');
        }

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: recordedGlued.id, trackId, startBeat: 28 },
        });

        await playMacro(macro.id);

        const replayedGlued = trackClips(trackId).find((clip) => clip.id !== recordedGlued.id);
        expect(replayedGlued).toBeDefined();
        expect(replayedGlued?.startBeat).toBe(16);
        expect(findClip(trackId, recordedGlued.id)?.startBeat).toBe(28);
    });
});
