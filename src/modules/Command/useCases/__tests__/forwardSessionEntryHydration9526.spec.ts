import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
import {
    captureDurableDocumentWitness,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    projectCrdtToStores,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { setActionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { syncActionReplayMetadata } from '../syncActionReplayMetadata';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'forward-role-session-hydration-9526';
const TRACK_ID = 'track-vocal';
const SECTION_ID = 's1';
const MARKER_ID = 'm1';
const PRESET_HEX: readonly string[] = ['#102030', '#405060', '#708090'];

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ActionCase = {
    readonly name: string;
    readonly action: AppAction;
};

type TargetedActionCase = ActionCase & {
    readonly targetField: string;
};

const ID_TARGETED_CASES: readonly TargetedActionCase[] = [
    {
        name: 'removeMarker',
        action: { type: 'removeMarker', payload: { markerId: MARKER_ID } },
        targetField: 'markerId',
    },
    {
        name: 'armTrack',
        action: { type: 'armTrack', payload: { trackId: TRACK_ID, armed: true } },
        targetField: 'trackId',
    },
    {
        name: 'setMarkerColor',
        action: { type: 'setMarkerColor', payload: { markerId: MARKER_ID, color: presetColor(2) } },
        targetField: 'markerId',
    },
    {
        name: 'renameSection',
        action: { type: 'renameSection', payload: { sectionId: SECTION_ID, name: 'Bridge' } },
        targetField: 'sectionId',
    },
];

const ALL_CASES: readonly ActionCase[] = [
    ...ID_TARGETED_CASES,
    { name: 'setMetronomeEnabled', action: { type: 'setMetronomeEnabled', payload: { enabled: true } } },
    { name: 'setPunchEnabled', action: { type: 'setPunchEnabled', payload: { enabled: true } } },
    { name: 'setTimeSignature', action: { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } } },
];

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function presetColor(index: number): string {
    const color = PRESET_HEX[index];
    if (color === undefined) {
        throw new Error(`Expected marker color preset ${index}`);
    }
    return color;
}

function registerProduction(deferSessionRestore: boolean): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
        deferSessionRestore,
    });
}

function primeProject(): void {
    const baseTrack = createTrack({ name: 'Lead Vocal', kind: 'audio', withoutDefaultDevice: true });
    const track = {
        ...baseTrack,
        id: TRACK_ID,
        gain: 0.8,
        pan: 0,
        armed: false,
    };
    trackStore.set({ tracks: [track], selectedTrackId: null });
    markerStore.set({
        markers: [{ id: MARKER_ID, name: 'Drop', beat: 4, color: presetColor(0) }],
        sections: [{ id: SECTION_ID, name: 'Intro', color: presetColor(0), startBeat: 0, endBeat: 16 }],
    });
    flushAutomergeStorageWrites();
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function readSavedMirror(): Record<string, unknown> {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    if (!raw) {
        throw new Error('Expected saved session mirror');
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.past) || parsed.past.length === 0) {
        throw new TypeError('Expected non-empty mirror past');
    }
    return parsed;
}

function readFirstSavedEntry(mirror: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(mirror.past)) {
        throw new TypeError('Expected mirror past array');
    }
    const first: unknown = mirror.past[0];
    if (!isRecord(first)) {
        throw new TypeError('Expected saved entry record');
    }
    return first;
}

function writeSavedPast(mirror: Record<string, unknown>, entry: Record<string, unknown>): void {
    mirror.past = [entry];
    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(mirror));
}

function reloadProjectFromStorage(tamper?: () => void): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (tamper) {
        tamper();
    }
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    markerStore.set({ markers: [], sections: [] });
    registerProduction(true);
    expect(undoStore.value).toMatchObject({ past: [], future: [] });
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function stripInverseExpectedGuards(): void {
    const mirror = readSavedMirror();
    const entry = structuredClone(readFirstSavedEntry(mirror));
    const inverse: unknown = entry.inverseAction;
    if (!isRecord(inverse) || !isRecord(inverse.payload)) {
        throw new TypeError('Expected inverse action payload record');
    }
    let stripped = 0;
    for (const key of Object.keys(inverse.payload)) {
        if (key.startsWith('expected')) {
            Reflect.deleteProperty(inverse.payload, key);
            stripped += 1;
        }
    }
    expect(stripped).toBeGreaterThan(0);
    writeSavedPast(mirror, entry);
}

function retargetInverseLeg(targetField: string): void {
    const mirror = readSavedMirror();
    const entry = structuredClone(readFirstSavedEntry(mirror));
    const inverse: unknown = entry.inverseAction;
    if (!isRecord(inverse) || !isRecord(inverse.payload)) {
        throw new TypeError('Expected inverse action payload record');
    }
    expect(typeof inverse.payload[targetField]).toBe('string');
    inverse.payload[targetField] = 'foreign-target-id';
    writeSavedPast(mirror, entry);
}

function pastActionTypes(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

describe('forward-role session entry hydration guards (#9526)', () => {
    let originalCreateStereoPanner: PropertyDescriptor | undefined;
    let audioContextRef: AudioContext | null = null;
    let unsubscribeFromHistory: () => void = () => undefined;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        audioContextRef = getAudioContext();
        originalCreateStereoPanner = Object.getOwnPropertyDescriptor(audioContextRef, 'createStereoPanner');
        Object.defineProperty(audioContextRef, 'createStereoPanner', {
            value: () => ({
                pan: {
                    value: 0,
                    setValueAtTime: () => undefined,
                    linearRampToValueAtTime: () => undefined,
                    exponentialRampToValueAtTime: () => undefined,
                    setTargetAtTime: () => undefined,
                    cancelScheduledValues: () => undefined,
                },
                connect: (destination: unknown) => destination,
                disconnect: () => undefined,
            }),
            configurable: true,
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('forward role session hydration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        unsubscribeFromHistory = subscribeToPublishedActionHistory({
            onHistory: syncActionReplayMetadata,
            onRootReplaced: resetActionReplayAuthority,
        });
        registerProduction(false);
    });

    afterEach(() => {
        unsubscribeFromHistory();
        unsubscribeFromHistory = () => undefined;
        clearActionHistory();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        trackStore.set({ tracks: [], selectedTrackId: null });
        markerStore.set({ markers: [], sections: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        if (audioContextRef) {
            if (originalCreateStereoPanner) {
                Object.defineProperty(audioContextRef, 'createStereoPanner', originalCreateStereoPanner);
            } else {
                Reflect.deleteProperty(audioContextRef, 'createStereoPanner');
            }
            audioContextRef = null;
        }
    });

    it.each(ALL_CASES)('persists and hydrates genuine $name describe entries', async ({ name, action }) => {
        primeProject();
        await executeAppAction(action);
        expect(undoStore.value?.past).toHaveLength(1);

        reloadProjectFromStorage();

        expect(pastActionTypes()).toEqual([name]);
    });

    it.each(ALL_CASES)('drops $name mirror entries whose inverse guards were stripped', async ({ action }) => {
        primeProject();
        await executeAppAction(action);
        expect(undoStore.value?.past).toHaveLength(1);

        reloadProjectFromStorage(stripInverseExpectedGuards);

        expect(undoStore.value?.past).toEqual([]);
    });

    it.each(ID_TARGETED_CASES)(
        'drops $name mirror entries whose inverse targets another id',
        async ({ action, targetField }) => {
            primeProject();
            await executeAppAction(action);
            expect(undoStore.value?.past).toHaveLength(1);

            reloadProjectFromStorage(() => retargetInverseLeg(targetField));

            expect(undoStore.value?.past).toEqual([]);
        }
    );
});
