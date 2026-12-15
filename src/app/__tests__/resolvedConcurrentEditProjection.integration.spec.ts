import { change, clone, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    findAutomergeProjectConflicts,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import { timeSignatureMapStore } from '#/modules/Transport/stores';

import { captureAgentProjectInspectionState } from '../captureCommandBatchPreflightState';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

import { fillActionDispatchRegisteredPorts } from './fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from './fillAudioEngineToken';

// Two collaborators change the same field at once. Automerge resolves the
// conflict to the same value on every peer, so each peer's stores must show
// that value and stay editable, with the project inspected the way bootstrap
// inspects it.

type TrackRow = Record<string, unknown> & { gain: number; id: string; name: string };
type ProjectDocument = {
    timeSignatureMap: { changes: { beat: number; denominator: number; id: string; numerator: number }[] };
    tracks: { selectedTrackId: null; tracks: TrackRow[] };
};

// Sorts above any random local actor, so the collaborator wins an equal-counter conflict.
const WINNING_PEER_ACTOR_ID = 'f'.repeat(64);

function trackRow(id: string, kind: 'master' | 'midi', outputId: string): TrackRow {
    return {
        activeAlternativeId: `alt-${id}`,
        alternatives: [{ clips: [], id: `alt-${id}`, name: 'Alternative 1' }],
        armed: false,
        automationMode: 'read',
        clips: [],
        collapsed: false,
        color: 'oklch(0.40 0.08 150)',
        devices: [],
        disabled: false,
        followChordTrack: false,
        freezeState: { status: 'unfrozen' },
        frozen: false,
        gain: 0.8,
        groupId: null,
        height: 80,
        hidden: false,
        id,
        inputId: null,
        inputMonitoring: 'auto',
        kind,
        midiFx: [],
        midiOutputTrackId: null,
        muted: false,
        name: id,
        notes: '',
        outputId,
        pan: 0,
        parentId: null,
        sends: [],
        soloSafe: false,
        soloed: false,
        vcaGroupId: null,
    };
}

function liveDocument(): Doc<ProjectDocument> {
    const document = getCrdtDoc<ProjectDocument>('root');
    if (!document) {
        throw new Error('Expected the live root document');
    }
    return document;
}

function seedProject(): void {
    createCrdtDoc('root');
    replaceCrdtDocInLineage({
        id: 'root',
        doc: change(clone(liveDocument()), (draft) => {
            draft.tracks = {
                selectedTrackId: null,
                tracks: [trackRow('master', 'master', 'hw_out'), trackRow('track-a', 'midi', 'master')],
            };
            draft.timeSignatureMap = { changes: [{ beat: 0, denominator: 4, id: 'ts-0', numerator: 4 }] };
        }),
    });
    projectCrdtToStores({ resetProjections: true });
}

/** The local edit and the collaborator's edit both start from the same document, then meet. */
function mergeConcurrentEdits(edit: (draft: ProjectDocument, side: 'local' | 'peer') => void): void {
    const base = liveDocument();
    const peer = change(clone(base, { actor: WINNING_PEER_ACTOR_ID }), (draft) => edit(draft, 'peer'));
    const local = change(clone(base), (draft) => edit(draft, 'local'));
    replaceCrdtDocInLineage({ id: 'root', doc: merge(local, peer) });
    expect(findAutomergeProjectConflicts({ document: liveDocument() })).not.toEqual([]);
}

function projectedTrack(id: string): Record<string, unknown> | undefined {
    return trackStore.value?.tracks.find((track) => track.id === id);
}

describe('a conflict two collaborators create by editing one field at once', () => {
    beforeEach(() => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 1)
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn(() => undefined)
        );
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        clearHandlerRegistry();
        clearUndoHistory();
        registerHandlerMap({ setTrackPan: getArrangementHandlers().setTrackPan });
        agentProjectRepairStateStore.set(null);
        seedProject();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
        clearHandlerRegistry();
        clearUndoHistory();
        vi.unstubAllGlobals();
    });

    it('projects the winning track gain and keeps the project editable', async () => {
        mergeConcurrentEdits((draft, side) => {
            draft.tracks.tracks[1]!.gain = side === 'peer' ? 0.7 : 0.6;
        });

        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(projectedTrack('track-a')).toMatchObject({ gain: 0.7 });

        await executeAppAction({
            type: 'setTrackPan',
            payload: { automationRecordingPolicy: 'suppressed', expectedPan: 0, pan: 0.25, trackId: 'track-a' },
        });
        flushAutomergeStorageWrites();

        expect(liveDocument().tracks.tracks[1]).toMatchObject({ gain: 0.7, pan: 0.25 });
        expect(projectedTrack('track-a')).toMatchObject({ gain: 0.7, pan: 0.25 });
    });

    it('projects the winning time signature', () => {
        mergeConcurrentEdits((draft, side) => {
            draft.timeSignatureMap.changes[0]!.numerator = side === 'peer' ? 7 : 3;
        });

        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(timeSignatureMapStore.value?.changes).toEqual([{ beat: 0, denominator: 4, id: 'ts-0', numerator: 7 }]);
    });

    it('projects the winning row when both collaborators replace the same track row', () => {
        mergeConcurrentEdits((draft, side) => {
            draft.tracks.tracks[1] = { ...trackRow('track-a', 'midi', 'master'), name: `${side} bass` };
        });

        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toBeNull();
        expect(projectedTrack('track-a')).toMatchObject({ name: 'peer bass' });
    });
});
