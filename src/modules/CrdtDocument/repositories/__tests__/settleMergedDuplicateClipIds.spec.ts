import { change, clone, init, merge, save, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import { durableBranchDoc } from '../../useCases/loadDurableDocWithIncrementals';
import { automergeRepository } from '../automergeRepository';
import { settleMergedDuplicateClipIds } from '../settleMergedDuplicateClipIds';

type TestClip = {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    type: 'audio' | 'midi';
};

type TestDoc = {
    tracks: {
        tracks: { id: string; kind: 'audio' | 'midi'; activeAlternativeId: string; clips: TestClip[] }[];
    };
    automation: {
        lanes: { id: string; trackId: string; clipId?: string }[];
    };
};

function makeClip(id: string, trackId: string): TestClip {
    return { id, trackId, name: id, startBeat: 0, endBeat: 4, type: 'audio' };
}

function buildDivergedDocs(): { local: Doc<TestDoc>; remote: Doc<TestDoc> } {
    const base = change(init<TestDoc>(), (draft) => {
        draft.tracks = {
            tracks: [
                { id: 'drums', kind: 'audio', activeAlternativeId: 'alt-drums', clips: [makeClip('clip-1', 'drums')] },
                { id: 'perc', kind: 'audio', activeAlternativeId: 'alt-perc', clips: [] },
                { id: 'loops', kind: 'audio', activeAlternativeId: 'alt-loops', clips: [] },
            ],
        };
        draft.automation = {
            lanes: [
                { id: 'lane-clip-1', trackId: 'drums', clipId: 'clip-1' },
                { id: 'lane-drums', trackId: 'drums' },
            ],
        };
    });

    const local = change(clone(base, { actor: 'f'.repeat(64) }), (draft) => {
        draft.tracks.tracks[0]!.clips.splice(0, 1);
        draft.tracks.tracks[1]!.clips.push(makeClip('clip-1', 'perc'));
        draft.automation.lanes[0]!.trackId = 'perc';
    });
    const remote = change(clone(base, { actor: '1'.repeat(64) }), (draft) => {
        draft.tracks.tracks[0]!.clips.splice(0, 1);
        draft.tracks.tracks[2]!.clips.push(makeClip('clip-1', 'loops'));
        draft.automation.lanes[0]!.trackId = 'loops';
    });
    return { local, remote };
}

function settledSummary(doc: Doc<TestDoc> | undefined) {
    return {
        percClips: doc?.tracks.tracks.find((track) => track.id === 'perc')?.clips,
        loopsClips: doc?.tracks.tracks.find((track) => track.id === 'loops')?.clips,
        clipLaneTrackId: doc?.automation.lanes.find((lane) => lane.id === 'lane-clip-1')?.trackId,
        trackLaneTrackId: doc?.automation.lanes.find((lane) => lane.id === 'lane-drums')?.trackId,
    };
}

const EXPECTED_SETTLED = {
    percClips: [],
    loopsClips: [makeClip('clip-1', 'loops')],
    clipLaneTrackId: 'loops',
    trackLaneTrackId: 'drums',
};

describe('CRDT merge boundary duplicate clip id settlement', () => {
    afterEach(() => {
        automergeRepository.removeDoc('root');
    });

    it('settles duplicate held clips and retargets clip-scoped automation lanes in mergeRemoteDoc', () => {
        const { local, remote } = buildDivergedDocs();

        automergeRepository.insertDoc('root', local);
        automergeRepository.mergeRemoteDoc('root', save(remote));

        expect(settledSummary(automergeRepository.getDoc<TestDoc>('root'))).toEqual(EXPECTED_SETTLED);
    });

    it('settles duplicate held clips in mergeBundle sync fallback and does not resurrect after winning track removal', async () => {
        const { local, remote } = buildDivergedDocs();

        automergeRepository.insertDoc('root', local);
        await automergeRepository.mergeBundle(new Map([['root', save(remote)]]));

        const merged = automergeRepository.getDoc<TestDoc>('root');
        expect(settledSummary(merged)).toEqual(EXPECTED_SETTLED);
        if (!merged) {
            throw new Error('Expected merged root document');
        }

        const afterRemove = change(clone(merged), (draft) => {
            const loopsIndex = draft.tracks.tracks.findIndex((track) => track.id === 'loops');
            if (loopsIndex !== -1) {
                draft.tracks.tracks.splice(loopsIndex, 1);
            }
        });
        expect(afterRemove.tracks.tracks.flatMap((track) => track.clips.map((clip) => clip.id))).toEqual([]);
    });

    it('settles duplicate held clips in durableBranchDoc.merge', () => {
        const { local, remote } = buildDivergedDocs();
        const remoteBytes = save(remote);

        const result = durableBranchDoc.merge(local, {
            doc: remote,
            bytes: remoteBytes,
            incrementalKeys: [],
        });

        expect(settledSummary(result.mergedDoc as Doc<TestDoc>)).toEqual(EXPECTED_SETTLED);
    });

    it('settles duplicate held clips in settleMergedDuplicateClipIds for branch-style merges', () => {
        const { local, remote } = buildDivergedDocs();
        expect(settledSummary(settleMergedDuplicateClipIds(merge(local, remote)))).toEqual(EXPECTED_SETTLED);
    });
});
