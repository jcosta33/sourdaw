import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, redo, setActionHistoryMetadataPort, undo } from '#/modules/Command/useCases';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';

import { automationCommands } from '../AutomationCommands';

type Root = { automation: { lanes: AutomationLane[] } };

/** Unevenly spaced values with one collinear point, so scale, invert and thin each change them. */
function lane(id: string, trackId: string): AutomationLane {
    return {
        id,
        trackId,
        parameterId: 'gain',
        parameterName: 'Gain',
        points: [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 1, value: 0.3, curve: 'linear', tension: 0 },
            { beat: 2, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 3, value: 0.8, curve: 'linear', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function readLane(id: string): AutomationLane {
    const projected = automationStore.value?.lanes.find((candidate) => candidate.id === id);
    const document = getCrdtDoc<Root>('root')?.automation.lanes.find((candidate) => candidate.id === id);
    if (!projected || !document) {
        throw new Error(`Expected lane ${id} in the document and its projection`);
    }
    expect(projected).toEqual(document);
    return structuredClone(document);
}

async function runCommand(id: string): Promise<void> {
    const action = automationCommands.find((entry) => entry.id === id)?.action;
    if (typeof action !== 'function') {
        throw new TypeError(`Expected a callable action for ${id}`);
    }
    await new Promise<void>((resolve) => {
        action(resolve);
    });
}

describe('palette automation commands through the real handlers, document and undo history', () => {
    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getAutomationHandlers());
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearUndoHistory();
        clearActionHistory();
        const tracks = ['track-a', 'track-b'].map((id) =>
            createTrack({ id, name: id, kind: 'midi', withoutDefaultDevice: true })
        );
        trackStore.set({ ...defaultTrackState, tracks, selectedTrackId: 'track-b' });
        automationStore.set({ lanes: [lane('lane-a', 'track-a'), lane('lane-b', 'track-b')] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set(defaultTrackState);
        automationStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(['scale-automation', 'invert-automation', 'thin-automation'])(
        '%s changes, undoes and redoes only the selected track lane',
        async (commandId) => {
            const otherLane = readLane('lane-a');
            const original = readLane('lane-b');

            await runCommand(commandId);
            const changed = readLane('lane-b');
            expect(readLane('lane-a')).toEqual(otherLane);
            expect(changed.points).not.toEqual(original.points);

            expect((await undo()).headConsumed).toBe(true);
            expect(readLane('lane-a')).toEqual(otherLane);
            expect(readLane('lane-b')).toEqual(original);

            await redo();
            expect(readLane('lane-a')).toEqual(otherLane);
            expect(readLane('lane-b')).toEqual(changed);
        }
    );
});
