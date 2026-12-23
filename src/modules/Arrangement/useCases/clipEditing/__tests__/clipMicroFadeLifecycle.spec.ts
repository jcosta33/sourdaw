import { describe, expect, it } from 'vitest';

import { type TempoTimeline } from '../../../models/TempoTimeline';
import { type Clip } from '../../../models/Track';
import { planEndTrim } from '../planEndTrim';
import { prepareAudioClipSlip } from '../prepareAudioClipSlip';
import { prepareAudioClipStartTrim } from '../prepareAudioClipStartTrim';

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

describe('clip skipMicroFade lifecycle on trim and slip', () => {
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
});
