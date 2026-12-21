import { change, from, getObjectId } from '@automerge/automerge';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { captureSelectionBounceRawAuthority } from '../captureSelectionBounceRawAuthority';

const mocks = vi.hoisted(() => ({
    getCrdtDoc: vi.fn<() => unknown>(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (original) => {
    const actual = await original<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        getCrdtDoc: mocks.getCrdtDoc,
    };
});

type RawAuthorityDoc = {
    tracks: {
        tracks: Array<{ id: string; kind: string; clips: unknown[] }>;
    };
    midi: {
        notesByClipId: Record<string, unknown>;
        ccByClipId: Record<string, unknown>;
        pitchBendByClipId: Record<string, unknown>;
    };
};

describe('captureSelectionBounceRawAuthority', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    function createDocWithTrack() {
        return from<RawAuthorityDoc>({
            tracks: { tracks: [{ id: 'track-1', kind: 'audio', clips: [] }] },
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        });
    }

    it('returns rawTrackAuthority and trackObjectId when expectedTrackObjectId matches with no clips or MIDI', () => {
        const doc = createDocWithTrack();
        const expectedTrackObjectId = getObjectId(doc.tracks.tracks[0]!);
        expect(expectedTrackObjectId).toBeTruthy();
        mocks.getCrdtDoc.mockReturnValue(doc);

        const result = captureSelectionBounceRawAuthority({
            trackId: 'track-1',
            expectedTrackObjectId: expectedTrackObjectId!,
        });

        expect(result.trackObjectId).toBe(expectedTrackObjectId);
        expect(result.rawTrackAuthority).not.toBeNull();
        expect(result.rawTrackAuthority?.trackObjectId).toBe(expectedTrackObjectId);
        expect(result.rawTrackAuthority?.rawDoc).toBe(doc);
        expect(result.rawTrackAuthority?.rawTracksNode).toBe(doc.tracks);
        expect(result.rawTrackAuthority?.rawTrack).toBe(doc.tracks.tracks[0]);
        expect(result.clipObjectIds).toEqual(new Map());
        expect(result.midiObjectIds).toEqual(new Map());
    });

    it('rejects a same-ID replaced track whose trackObjectId mismatches expectedTrackObjectId even with empty clips and midiClipIds', () => {
        const initialDoc = createDocWithTrack();
        const expectedTrackObjectId = getObjectId(initialDoc.tracks.tracks[0]!);
        const replacedDoc = change(initialDoc, (draft) => {
            draft.tracks.tracks[0] = { id: 'track-1', kind: 'audio', clips: [] };
        });
        const actualTrackObjectId = getObjectId(replacedDoc.tracks.tracks[0]!);
        expect(expectedTrackObjectId).toBeTruthy();
        expect(actualTrackObjectId).toBeTruthy();
        expect(actualTrackObjectId).not.toBe(expectedTrackObjectId);
        mocks.getCrdtDoc.mockReturnValue(replacedDoc);

        const result = captureSelectionBounceRawAuthority({
            trackId: 'track-1',
            expectedTrackObjectId: expectedTrackObjectId!,
        });

        expect(result).toEqual({
            rawTrackAuthority: null,
            trackObjectId: null,
            clipObjectIds: new Map(),
            midiObjectIds: new Map(),
        });
    });
});
