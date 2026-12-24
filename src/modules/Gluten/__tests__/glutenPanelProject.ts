import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, type Track, trackStore } from '#/modules/Arrangement/stores';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, registerProductionCommandHandlers } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { glutenMeterStore, glutenStore } from '../stores/glutenStore';

/** An empty project on the real command and document path, for specs that press the panel's controls. */
export async function openGlutenProject(): Promise<void> {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    clearUndoHistory();
    configureAutomergeStoragePort(null);
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
    const transition = runProjectLoadTransaction();
    if (!(await transition.prepare()) || !transition.activate()) {
        throw new Error('Expected the project to open');
    }
    resetCrdtProjectAuthority('gluten-panel');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    glutenStore.set({});
    glutenMeterStore.set({});
}

export function closeGlutenProject(): void {
    clearHandlerRegistry();
    trackStore.set({ ...defaultTrackState, tracks: [] });
    flushAutomergeStorageWrites();
    removeCrdtDoc('root');
    configureAutomergeStoragePort(null);
    glutenStore.set({});
    clearUndoHistory();
}

/** Puts one Gluten, `a` on the track `track`, into the open project with these saved values. */
export function addGlutenDevice(parameterValues: Readonly<Record<string, number>>): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'track',
                    name: 'Compressor',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'a',
                            name: 'Gluten',
                            type: 'gluten',
                            bypassed: false,
                            parameterValues: { ...parameterValues },
                        },
                    ],
                },
            ],
        }).tracks,
    });
    flushAutomergeStorageWrites();
}

export function savedGlutenValue(param: string): number | undefined {
    const track = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0];
    if (!track?.devices[0]) {
        throw new Error('Expected the committed Gluten device');
    }
    return track.devices[0].parameterValues[param];
}

export function undoStepCount(): number {
    return undoHistoryStore.value?.past.length ?? 0;
}
