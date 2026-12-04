import { change, clone, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { agentProjectRepairStateStore } from '../../../stores/agentProjectRepairStateStore';
import { createCrdtDoc } from '../../createCrdtDoc';
import { getCrdtDoc } from '../../getCrdtDoc';
import { registerCrdtStorageRuntime } from '../../registerCrdtStorageRuntime';
import { removeCrdtDoc } from '../../removeCrdtDoc';
import { replaceCrdtDocInLineage } from '../../replaceCrdtDocInLineage';
import { setupProjectionBridge } from '../setupProjectionBridge';

// The store projects the document, and a local durable edit that has not
// flushed yet is the only thing the document does not carry. A projection must
// leave the store's durable fields equal to the document, except for the keys
// that pending edit changed, which win until it flushes and then reach the
// document.

type TransportSlot = {
    tempo?: number;
    metronomeEnabled?: boolean;
    isLooping?: boolean;
    loopStart?: number;
    loopEnd?: number;
    punchInEnabled?: boolean;
    punchInBeat?: number;
    punchOutBeat?: number;
};
type RootDocument = { transport?: TransportSlot };

// Sorts after the local actor, so its write wins an Automerge conflict.
const WINNING_PEER_ACTOR_ID = 'ffffffffffffffff';
const EARLIER_PEER_ACTOR_ID = 'bbbbbbbbbbbbbbbb';
const LOCAL_TEMPO = 100;
const PEER_TEMPO = 150;

let unsubscribe_projection: (() => void) | null = null;

function live_document(): Doc<RootDocument> {
    const doc = getCrdtDoc<RootDocument>('root');
    if (!doc) {
        throw new Error('Expected a live root document');
    }
    return doc;
}

function transport_slot(): TransportSlot {
    const slot = live_document().transport;
    if (!slot) {
        throw new Error('Expected the transport slot in the document');
    }
    return slot;
}

function peer_edit_from(
    base: Doc<RootDocument>,
    edit: (draft: RootDocument) => void,
    actorId = WINNING_PEER_ACTOR_ID
): Doc<RootDocument> {
    return change(clone(base, actorId), edit);
}

function receive(remote: Doc<RootDocument>): void {
    replaceCrdtDocInLineage({ id: 'root', doc: merge(clone(live_document()), remote) });
}

function set_peer_tempo(draft: RootDocument): void {
    if (!draft.transport) {
        throw new Error('Expected the transport slot in the forked document');
    }
    draft.transport.tempo = PEER_TEMPO;
}

function collaborator_wins_conflict_over_flushed_local_tempo(): void {
    // The collaborator's tempo was projected once already, so the slot the
    // conflict resolves to is byte-identical to the slot last hydrated.
    const base = clone(live_document());
    receive(peer_edit_from(base, set_peer_tempo, EARLIER_PEER_ACTOR_ID));
    expect(transportStore.value?.tempo).toBe(PEER_TEMPO);
    transportStore.set({ ...defaultTransportState, ...transportStore.value, tempo: LOCAL_TEMPO });
    flushAutomergeStorageWrites();
    expect(transport_slot().tempo).toBe(LOCAL_TEMPO);

    // The collaborator reaches the same tempo through more edits than the
    // local one took, so its write carries the greater counter and wins.
    const peerOvershoot = peer_edit_from(base, (draft) => {
        if (draft.transport) {
            draft.transport.tempo = PEER_TEMPO + 2;
        }
    });
    const peerSettled = change(
        change(peerOvershoot, (draft) => {
            if (draft.transport) {
                draft.transport.tempo = PEER_TEMPO + 1;
            }
        }),
        set_peer_tempo
    );
    receive(peerSettled);
}

describe('projecting the document into the transport store', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        resetAutomergeStorageProjections('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        unsubscribe_projection = setupProjectionBridge();
    });

    afterEach(() => {
        unsubscribe_projection?.();
        unsubscribe_projection = null;
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('keeps a metronome toggle that has not flushed and takes the collaborator tempo, then writes the toggle', () => {
        const base = clone(live_document());
        transportStore.set({ ...defaultTransportState, metronomeEnabled: !defaultTransportState.metronomeEnabled });

        receive(peer_edit_from(base, set_peer_tempo));

        expect(transportStore.value).toMatchObject({
            metronomeEnabled: !defaultTransportState.metronomeEnabled,
            tempo: PEER_TEMPO,
        });

        flushAutomergeStorageWrites();

        expect(transport_slot()).toMatchObject({
            metronomeEnabled: !defaultTransportState.metronomeEnabled,
            tempo: PEER_TEMPO,
        });
        expect(transportStore.value).toMatchObject({
            metronomeEnabled: !defaultTransportState.metronomeEnabled,
            tempo: PEER_TEMPO,
        });
    });

    it('keeps an unflushed local tempo the collaborator also changed, and writes it over theirs', () => {
        const base = clone(live_document());
        transportStore.set({ ...defaultTransportState, tempo: LOCAL_TEMPO });

        receive(peer_edit_from(base, set_peer_tempo));

        flushAutomergeStorageWrites();

        expect(transport_slot().tempo).toBe(LOCAL_TEMPO);
        expect(transportStore.value?.tempo).toBe(LOCAL_TEMPO);
    });

    // Current behaviour, pinned until #7659 decides which outcome is intended. A collaborator's
    // winning concurrent write is an Automerge conflict, which raises the repair state and stops
    // projection before any store hydrates: the document follows the collaborator while the
    // store keeps the local tempo.
    it('raises the repair state and keeps the local tempo when the collaborator wins a conflict over a flushed local tempo', () => {
        collaborator_wins_conflict_over_flushed_local_tempo();

        expect(transport_slot().tempo).toBe(PEER_TEMPO);
        expect(agentProjectRepairStateStore.value).toMatchObject({
            status: 'repair-required',
            repairCandidates: [expect.objectContaining({ kind: 'choose-automerge-conflict-value' })],
        });
        expect(transportStore.value?.tempo).toBe(LOCAL_TEMPO);
    });

    // The alternative #7659 weighs, which this spec claimed before the inspection port was filled.
    // The case above pins every step before the last assertion, so this one fails only because
    // the store does not follow the document.
    it.fails('follows the document when the collaborator wins a conflict over a flushed local tempo', () => {
        collaborator_wins_conflict_over_flushed_local_tempo();

        expect(transportStore.value?.tempo).toBe(PEER_TEMPO);
    });

    // Each edit alone leaves a valid pair, but the two together are a pair the
    // store's sanitizer would reset to defaults. The rebase must not author that
    // reset: the write falls back to the document, which keeps the peer's edit.
    it('keeps the document loop when a local loop end and a peer loop start only conflict together', () => {
        transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 0, loopEnd: 16 });
        flushAutomergeStorageWrites();
        const base = clone(live_document());

        transportStore.set({ ...defaultTransportState, ...transportStore.value, loopEnd: 12 });
        receive(
            peer_edit_from(base, (draft) => {
                if (draft.transport) {
                    draft.transport.loopStart = 14;
                }
            })
        );
        flushAutomergeStorageWrites();

        const expected = { isLooping: true, loopStart: 14, loopEnd: 16 };
        expect(transport_slot()).toMatchObject(expected);
        expect(transportStore.value).toMatchObject(expected);
    });

    it('keeps the document punch range when a local punch out and a peer punch in only conflict together', () => {
        transportStore.set({
            ...defaultTransportState,
            punchInEnabled: true,
            punchInBeat: 0,
            punchOutBeat: 16,
        });
        flushAutomergeStorageWrites();
        const base = clone(live_document());

        transportStore.set({ ...defaultTransportState, ...transportStore.value, punchOutBeat: 12 });
        receive(
            peer_edit_from(base, (draft) => {
                if (draft.transport) {
                    draft.transport.punchInBeat = 14;
                }
            })
        );
        flushAutomergeStorageWrites();

        const expected = { punchInEnabled: true, punchInBeat: 14, punchOutBeat: 16 };
        expect(transport_slot()).toMatchObject(expected);
        expect(transportStore.value).toMatchObject(expected);
    });

    it('keeps a local loop end that stays valid beside a peer loop start', () => {
        transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 0, loopEnd: 16 });
        flushAutomergeStorageWrites();
        const base = clone(live_document());

        transportStore.set({ ...defaultTransportState, ...transportStore.value, loopEnd: 20 });
        receive(
            peer_edit_from(base, (draft) => {
                if (draft.transport) {
                    draft.transport.loopStart = 14;
                }
            })
        );
        flushAutomergeStorageWrites();

        const expected = { isLooping: true, loopStart: 14, loopEnd: 20 };
        expect(transport_slot()).toMatchObject(expected);
        expect(transportStore.value).toMatchObject(expected);
    });
});
