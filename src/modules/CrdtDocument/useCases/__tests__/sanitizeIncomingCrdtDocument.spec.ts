import { change, init, type Doc } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { sanitizeIncomingCrdtDocument } from '../sanitizeIncomingCrdtDocument';

type IncomingDocument = {
    actionHistory?: unknown;
    tracks?: unknown;
    automation?: unknown;
};

function validClip(id: string, trackId: string) {
    return { id, trackId, name: id, startBeat: 0, endBeat: 4, type: 'audio' };
}

describe('sanitizeIncomingCrdtDocument', () => {
    it('should return an already valid document without adding a local change', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.actionHistory = {
                entries: [
                    {
                        id: 'valid-entry',
                        label: 'Peer action',
                        actionKind: 'setTempo',
                        source: 'manual',
                        timestamp: 1,
                        reverted: false,
                    },
                ],
            };
            draft.tracks = {
                tracks: [
                    {
                        id: 'loops',
                        kind: 'audio',
                        activeAlternativeId: 'alt-loops',
                        clips: [validClip('clip-1', 'loops')],
                        alternatives: [],
                    },
                    {
                        id: 'perc',
                        kind: 'audio',
                        activeAlternativeId: 'alt-perc',
                        clips: [validClip('clip-2', 'perc')],
                        alternatives: [],
                    },
                ],
            };
        });

        expect(sanitizeIncomingCrdtDocument(document)).toBe(document);
    });

    it('should preserve valid display metadata while stripping executable, unknown, and invalid peer rows', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.actionHistory = {
                entries: [
                    {
                        id: 'valid-entry',
                        label: 'Peer action',
                        actionKind: 'setTempo',
                        source: 'manual',
                        timestamp: 1,
                        reverted: false,
                        action: { type: 'setTempo' },
                        inverseAction: { type: 'setTempo' },
                        unknownField: 'drop me',
                    },
                    { id: 'invalid-entry', action: { type: 'stopPlayback' } },
                ],
            };
        });

        // sanitizeIncomingCrdtDocument returns Doc<unknown>; the input was built as
        // Doc<IncomingDocument>, so re-affirming that shape here is sound.
        const sanitized = sanitizeIncomingCrdtDocument(document) as Doc<IncomingDocument>;

        expect(sanitized.actionHistory).toEqual({
            entries: [
                {
                    id: 'valid-entry',
                    label: 'Peer action',
                    actionKind: 'setTempo',
                    source: 'manual',
                    timestamp: 1,
                    reverted: false,
                },
            ],
        });
    });

    it('deduplicates held clip ids and retargets clip-scoped automation lanes to the winning track', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.tracks = {
                tracks: [
                    {
                        id: 'perc',
                        kind: 'audio',
                        activeAlternativeId: 'alt-perc',
                        clips: [validClip('clip-1', 'perc')],
                    },
                    {
                        id: 'loops',
                        kind: 'audio',
                        activeAlternativeId: 'alt-loops',
                        clips: [validClip('clip-1', 'loops')],
                    },
                ],
            };
            draft.automation = {
                lanes: [
                    { id: 'lane-clip', trackId: 'perc', clipId: 'clip-1', parameterId: 'gain' },
                    { id: 'lane-track', trackId: 'perc', parameterId: 'volume' },
                ],
            };
        });

        const sanitized = sanitizeIncomingCrdtDocument(document) as Doc<IncomingDocument>;

        expect(sanitized.tracks).toEqual({
            tracks: [
                { id: 'perc', kind: 'audio', activeAlternativeId: 'alt-perc', clips: [] },
                {
                    id: 'loops',
                    kind: 'audio',
                    activeAlternativeId: 'alt-loops',
                    clips: [validClip('clip-1', 'loops')],
                },
            ],
        });
        expect(sanitized.automation).toEqual({
            lanes: [
                { id: 'lane-clip', trackId: 'loops', clipId: 'clip-1', parameterId: 'gain' },
                { id: 'lane-track', trackId: 'perc', parameterId: 'volume' },
            ],
        });
    });

    it('settles invalid actionHistory and duplicate held clip ids in one pass', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.actionHistory = {
                entries: [{ id: 'bad-entry', action: { type: 'stopPlayback' } }],
            };
            draft.tracks = {
                tracks: [
                    { id: 'perc', kind: 'audio', clips: [validClip('clip-1', 'perc')] },
                    { id: 'loops', kind: 'audio', clips: [validClip('clip-1', 'loops')] },
                ],
            };
        });

        const sanitized = sanitizeIncomingCrdtDocument(document) as Doc<IncomingDocument>;

        expect(sanitized.actionHistory).toEqual({ entries: [] });
        expect(sanitized.tracks).toEqual({
            tracks: [
                { id: 'perc', kind: 'audio', clips: [] },
                { id: 'loops', kind: 'audio', clips: [validClip('clip-1', 'loops')] },
            ],
        });
    });

    it('does not let an empty-id track beat a valid track or corrupt clip-scoped automation lanes', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.tracks = {
                tracks: [
                    { id: '', kind: 'audio', clips: [validClip('clip-1', '')] },
                    { id: 'drums', kind: 'audio', clips: [validClip('clip-1', 'drums')] },
                ],
            };
            draft.automation = {
                lanes: [{ id: 'lane-clip', trackId: 'drums', clipId: 'clip-1', parameterId: 'gain' }],
            };
        });

        expect(sanitizeIncomingCrdtDocument(document)).toBe(document);
    });

    it('does not let a malformed clip beat or delete a valid clip on a later-sorting track', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.tracks = {
                tracks: [
                    { id: 'alpha', kind: 'audio', clips: [{ id: 'clip-1', broken: true }] },
                    { id: 'zebra', kind: 'audio', clips: [validClip('clip-1', 'zebra')] },
                ],
            };
            draft.automation = {
                lanes: [{ id: 'lane-clip', trackId: 'zebra', clipId: 'clip-1', parameterId: 'gain' }],
            };
        });

        expect(sanitizeIncomingCrdtDocument(document)).toBe(document);
    });

    it('does not let a malformed alternative beat a valid inactive alternative or corrupt clip automation', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.tracks = {
                tracks: [
                    {
                        id: 'alpha',
                        kind: 'audio',
                        activeAlternativeId: 'alt-alpha-active',
                        clips: [],
                        alternatives: [
                            { id: 'alt-alpha-active', name: 'Active', clips: [] },
                            { id: 'alt-alpha-malformed', clips: [validClip('clip-1', 'alpha')] },
                            { id: '', name: 'Empty id', clips: [validClip('clip-1', 'alpha')] },
                        ],
                    },
                    {
                        id: 'zebra',
                        kind: 'audio',
                        activeAlternativeId: 'alt-zebra-active',
                        clips: [],
                        alternatives: [
                            { id: 'alt-zebra-active', name: 'Active', clips: [] },
                            { id: 'alt-zebra-inactive', name: 'Take 2', clips: [validClip('clip-1', 'zebra')] },
                        ],
                    },
                ],
            };
            draft.automation = {
                lanes: [{ id: 'lane-clip', trackId: 'zebra', clipId: 'clip-1', parameterId: 'gain' }],
            };
        });

        expect(sanitizeIncomingCrdtDocument(document)).toBe(document);
    });

    it('returns hostile non-array and non-object tracks or automation shapes without throwing', () => {
        const document = change(init<IncomingDocument>(), (draft) => {
            draft.tracks = { tracks: 'not-an-array' };
            draft.automation = 'not-an-object';
        });

        expect(() => sanitizeIncomingCrdtDocument(document)).not.toThrow();
        expect(sanitizeIncomingCrdtDocument(document)).toBe(document);
    });
});
