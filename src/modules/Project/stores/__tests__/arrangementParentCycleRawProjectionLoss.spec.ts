import { beforeEach, describe, expect, it } from 'vitest';

import {
    createAutomergeStorage,
    findAutomergeStorageRawProjectionLosses,
} from '#/infra/store/storage/createAutomergeStorage';

import {
    defaultArrangementId,
    discard_arrangements_raw_keys,
    sanitize_arrangement_store_state,
} from '../arrangementStore';

/**
 * A saved arrangement whose folders name each other as parent is repaired when
 * it becomes live tracks (`restoreTrackSnapshot`). The slot's inbound sanitizer
 * must not repair it too: the loss detector demands every raw scalar survive,
 * so a cleared `parentId` would hold the whole project in repair-required.
 *
 * The rows omit `alternatives` and `activeAlternativeId`, which normalization
 * fills without losing anything. That keeps the state off the sanitizer's exact
 * branch, so the rows really reach `normalize_track_rows`.
 */
function folder(id: string, parentId: string | null): Record<string, unknown> {
    return {
        id,
        name: id,
        kind: 'folder',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function document(
    tracks: readonly Record<string, unknown>[],
    tracksExtras: Record<string, unknown> = {}
): Record<string, unknown> {
    return {
        arrangements: {
            activeArrangementId: defaultArrangementId,
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks, selectedTrackId: null, ...tracksExtras },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
        },
    };
}

describe('arrangement parent cycles and the raw projection loss detector', () => {
    beforeEach(() => {
        createAutomergeStorage('root', 'arrangements', {
            discardsRaw: discard_arrangements_raw_keys,
        }).registerInboundSanitizer?.(sanitize_arrangement_store_state);
    });

    it('reports no loss for a saved arrangement whose folders name each other as parent', () => {
        const losses = findAutomergeStorageRawProjectionLosses({
            docId: 'root',
            document: document([folder('folder-a', 'folder-b'), folder('folder-b', 'folder-a')]),
        });

        expect(losses).toEqual([]);
    });

    it('reports no loss for the acyclic control', () => {
        const losses = findAutomergeStorageRawProjectionLosses({
            docId: 'root',
            document: document([folder('folder-a', null), folder('folder-b', 'folder-a')]),
        });

        expect(losses).toEqual([]);
    });

    it('still reports a key the slot keeps and cannot read, so the detector is observing this document', () => {
        const losses = findAutomergeStorageRawProjectionLosses({
            docId: 'root',
            document: document([folder('folder-a', 'folder-b'), folder('folder-b', 'folder-a')], {
                foo: 'unreadable',
            }),
        });

        expect(losses).toEqual(['arrangements']);
    });
});
