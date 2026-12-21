import { describe, expect, it } from 'vitest';

import { type TempoAudioSourcePromotionSnapshot } from '../../events/tempoAudioSourceSnapshots';
import { tempoAudioSourceCoverageMatches } from '../tempoAudioSourceCoverage';

type ClipDelta = TempoAudioSourcePromotionSnapshot['clips'][number];

function fixture(trackId = 'track', clipId = 'clip') {
    const clip = { id: clipId, trackId, type: 'audio', startBeat: 0, endBeat: 12, audioOffsetBeats: 8 };
    const track = { id: trackId, activeAlternativeId: 'main', alternatives: [], clips: [clip] };
    const delta: ClipDelta = {
        trackId,
        collection: 'active',
        alternativeId: 'main',
        clipId,
        inputs: { startBeat: 0, endBeat: 12, audioOffsetBeats: 8 },
        before: {},
        after: { audioOffsetSeconds: 4, audioUnwrappedOffsetSeconds: 4 },
    };
    return { clip, track, delta };
}

function promotion(clips: readonly ClipDelta[]): TempoAudioSourcePromotionSnapshot {
    return { version: 1, clips, takes: [], regions: [], gaps: [], gapFieldPresence: [] };
}

describe('tempo audio source clip coverage matching', () => {
    it('bounds candidate identity reads for dense distinct clips', () => {
        let reads = 0;
        const tracks = Array.from({ length: 8 }, (_, trackIndex) => {
            const rows = Array.from({ length: 16 }, (_, clipIndex) =>
                fixture(`track-${trackIndex}`, `clip-${clipIndex}`)
            );
            return { ...fixture(`track-${trackIndex}`).track, clips: rows.map((row) => row.clip), rows };
        });
        const deltas = tracks.flatMap((track) =>
            track.rows.map(({ delta }) => ({
                ...delta,
                get trackId() {
                    reads += 1;
                    return delta.trackId;
                },
            }))
        );
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks } }, promotion(deltas))).toBe(true);
        expect(reads).toBeLessThanOrEqual(deltas.length * 4);
    });

    it('matches distinct tracks and inactive alternatives without confusing identity fields', () => {
        const first = fixture('track|one', 'same');
        const second = fixture('track', 'same');
        const inactive = fixture('track|one', 'same');
        const tracks = [{ ...first.track, alternatives: [{ id: 'alt|one', clips: [inactive.clip] }] }, second.track];
        const alternative: ClipDelta = { ...inactive.delta, collection: 'alternative', alternativeId: 'alt|one' };
        const deltas = [first.delta, second.delta, alternative];
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks } }, promotion(deltas))).toBe(true);
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks } }, promotion(deltas.slice(0, 2)))).toBe(false);
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks } }, promotion([first.delta, alternative]))).toBe(
            false
        );
        expect(
            tempoAudioSourceCoverageMatches(
                { tracks: { tracks } },
                promotion([first.delta, second.delta, { ...alternative, alternativeId: 'wrong' }])
            )
        ).toBe(false);
        expect(
            tempoAudioSourceCoverageMatches(
                { tracks: { tracks } },
                promotion([first.delta, second.delta, { ...alternative, clipId: 'wrong' }])
            )
        ).toBe(false);
        expect(
            tempoAudioSourceCoverageMatches(
                { tracks: { tracks } },
                promotion([first.delta, second.delta, { ...alternative, collection: 'active' }])
            )
        ).toBe(false);
    });

    it('preserves existential matching for duplicate candidates and ignores extra rows and holes', () => {
        const { track, delta } = fixture();
        const wrong = { ...delta, inputs: { ...delta.inputs, endBeat: 99 } };
        const document = { tracks: { tracks: [track] } };
        expect(tempoAudioSourceCoverageMatches(document, promotion([wrong, delta]))).toBe(true);
        expect(tempoAudioSourceCoverageMatches(document, promotion([fixture('other').delta, delta]))).toBe(true);
        expect(tempoAudioSourceCoverageMatches(document, promotion([delta, wrong]))).toBe(true);
        expect(tempoAudioSourceCoverageMatches(document, promotion([wrong]))).toBe(false);
        expect(
            tempoAudioSourceCoverageMatches(document, promotion([{ ...delta, before: { audioOffsetSeconds: 99 } }]))
        ).toBe(false);
        const sparse: ClipDelta[] = [];
        sparse[2] = delta;
        expect(tempoAudioSourceCoverageMatches(document, promotion(sparse))).toBe(true);
        expect(tempoAudioSourceCoverageMatches(document, promotion([]))).toBe(false);
    });

    it('matches after state when a legacy take still requires the clip', () => {
        const { clip, track, delta } = fixture();
        const canonical = { ...clip, audioOffsetSeconds: 4, audioUnwrappedOffsetSeconds: 4 };
        const document = {
            tracks: { tracks: [{ ...track, clips: [canonical], alternatives: [{ id: 'main', clips: [clip] }] }] },
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'track',
                        takes: [{ id: 'take', clipId: 'clip', startBeat: 0, endBeat: 12, sourceOffsetBeats: 8 }],
                        activeCompRegions: [],
                    },
                ],
            },
        };
        const source = {
            ...promotion([delta]),
            takes: [
                {
                    trackId: 'track',
                    laneId: 'lane',
                    takeId: 'take',
                    clipId: 'clip',
                    inputs: { startBeat: 0, endBeat: 12, sourceOffsetBeats: 8 },
                    before: {},
                    after: { sourceOffsetSeconds: 4 },
                },
            ],
        };
        expect(tempoAudioSourceCoverageMatches(document, source)).toBe(true);
        expect(
            tempoAudioSourceCoverageMatches(document, {
                ...source,
                clips: [{ ...delta, after: { audioOffsetSeconds: 5 } }],
            })
        ).toBe(false);
    });

    it('fails closed for malformed raw tracks and requires a promotion for legacy clips', () => {
        const { track } = fixture();
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks: [track] } })).toBe(false);
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks: 'invalid' } }, promotion([]))).toBe(false);
        expect(tempoAudioSourceCoverageMatches({ tracks: { tracks: [] } })).toBe(true);
    });
});
