import { describe, expect, it } from 'vitest';

import { type TempoTimeline } from '../../../models/TempoTimeline';
import { normalizeTrack, type Clip } from '../../../models/Track';
import { decodeTrackSnapshot } from '../../../stores/trackSnapshotDecode';
import { buildDuplicateClipInput } from '../../clip/buildDuplicateClipInput';
import { audioClipSlipState } from '../audioClipSlipState';
import { audioClipStartTrimState } from '../audioClipStartTrimState';
import { planEndTrim } from '../planEndTrim';
import { prepareAudioClipSlip } from '../prepareAudioClipSlip';
import { prepareAudioClipStartTrim } from '../prepareAudioClipStartTrim';
import { projectClipFields } from '../projectClipFields';
import { stripCutEdgeMicroFades } from '../stripCutEdgeMicroFades';

const timeline: TempoTimeline = {
    tempoAtBeat: () => 120,
    secondsAtBeat: (beat) => beat * 0.5,
    beatAtSeconds: (seconds) => seconds * 2,
};

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Bounced',
        startBeat: 4,
        endBeat: 8,
        type: 'audio',
        audioBufferId: 'buf-1',
        audioOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

describe('clip skipMicroFade lifecycle on trim, slip, cut, projection, and normalization', () => {
    it('prepareAudioClipStartTrim clears skipMicroFadeIn without leaving false/undefined and keeps skipMicroFadeOut', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = prepareAudioClipStartTrim(before, 5, timeline);
        expect(after).not.toBeNull();
        expect(Object.hasOwn(after!, 'skipMicroFadeIn')).toBe(false);
        expect(after!.skipMicroFadeOut).toBe(true);
    });

    it('prepareAudioClipStartTrim preserves skipMicroFadeIn when startBeat is unchanged', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = prepareAudioClipStartTrim(before, 4, timeline);
        expect(after).not.toBeNull();
        expect(after!.skipMicroFadeIn).toBe(true);
        expect(after!.skipMicroFadeOut).toBe(true);
    });

    it('audioClipStartTrimState includes skipMicroFadeIn in optionalFields', () => {
        expect(audioClipStartTrimState.optionalFields).toContain('skipMicroFadeIn');
    });

    it('planEndTrim clears skipMicroFadeOut without leaving false/undefined and keeps skipMicroFadeIn', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = planEndTrim(before, 7);
        expect(after).not.toBeNull();
        expect(after!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(after!, 'skipMicroFadeOut')).toBe(false);
    });

    it('planEndTrim preserves skipMicroFadeOut when endBeat is unchanged', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = planEndTrim(before, 8);
        expect(after).not.toBeNull();
        expect(after!.skipMicroFadeIn).toBe(true);
        expect(after!.skipMicroFadeOut).toBe(true);
    });

    it('projectClipFields clears skipMicroFadeOut on trimClipEnd when endBeat changes', () => {
        const clip = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const projected = normalizeTrack({ id: 'track-1', name: 'Audio', kind: 'audio', clips: [clip] });
        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'clip-1', newEndBeat: 7 } }, projected);
        expect(projected.clips[0]!.endBeat).toBe(7);
        expect(projected.clips[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(projected.clips[0]!, 'skipMicroFadeOut')).toBe(false);
    });

    it('prepareAudioClipSlip clears both skipMicroFadeIn and skipMicroFadeOut when offset changes', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = prepareAudioClipSlip({ clip: before, lanes: [] }, 0.5, timeline);
        expect(after).not.toBeNull();
        expect(Object.hasOwn(after!.clip, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(after!.clip, 'skipMicroFadeOut')).toBe(false);
    });

    it('prepareAudioClipSlip preserves skipMicroFade flags when offset delta is zero', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = prepareAudioClipSlip({ clip: before, lanes: [] }, 0, timeline);
        expect(after).not.toBeNull();
        expect(after!.clip.skipMicroFadeIn).toBe(true);
        expect(after!.clip.skipMicroFadeOut).toBe(true);
    });

    it('audioClipSlipState.projectClip clears flags on forward slip and restores them on undo', () => {
        const before = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const after = makeAudioClip();
        const forwarded = audioClipSlipState.projectClip(before, after);
        expect(Object.hasOwn(forwarded, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(forwarded, 'skipMicroFadeOut')).toBe(false);

        const restored = audioClipSlipState.projectClip(forwarded, before);
        expect(restored.skipMicroFadeIn).toBe(true);
        expect(restored.skipMicroFadeOut).toBe(true);
    });

    it('stripCutEdgeMicroFades drops only cut edges without writing false or undefined', () => {
        const clip = makeAudioClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        const left = stripCutEdgeMicroFades(clip, { start: false, end: true });
        expect(left.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(left, 'skipMicroFadeOut')).toBe(false);

        const right = stripCutEdgeMicroFades(clip, { start: true, end: false });
        expect(Object.hasOwn(right, 'skipMicroFadeIn')).toBe(false);
        expect(right.skipMicroFadeOut).toBe(true);
    });

    it('omits explicit false for skipMicroFade flags during decodeTrackSnapshot and duplication', () => {
        const baseTrack = normalizeTrack({
            id: 'track-1',
            name: 'Audio',
            kind: 'audio',
            clips: [makeAudioClip({ skipMicroFadeIn: false, skipMicroFadeOut: false })],
        });
        const decoded = decodeTrackSnapshot(baseTrack);
        expect(decoded).not.toBeNull();
        expect(Object.hasOwn(decoded!.clips[0]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(decoded!.clips[0]!, 'skipMicroFadeOut')).toBe(false);

        const duplicated = buildDuplicateClipInput(makeAudioClip({ skipMicroFadeIn: false, skipMicroFadeOut: true }), {
            targetClipId: 'clip-2',
            destinationTrackId: 'track-1',
            startBeat: 8,
            existingClipNames: [],
        });
        expect(Object.hasOwn(duplicated, 'skipMicroFadeIn')).toBe(false);
        expect(duplicated.skipMicroFadeOut).toBe(true);
    });
});
