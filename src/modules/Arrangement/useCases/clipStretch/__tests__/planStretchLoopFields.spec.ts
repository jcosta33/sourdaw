import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { planStretchLoopFields } from '../planStretchLoopFields';

describe('planStretchLoopFields', () => {
    it('changes nothing when the clip keeps its length', () => {
        // Scaling an anchor about this start by one does not give the anchor back bit for bit.
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0.7,
            endBeat: 4.7,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.1,
            audioLoopPassOriginBeat: 0.1,
            audioOffsetSeconds: 0,
            stretchMode: 'repitch',
        });

        expect(clip.startBeat + (0.1 - clip.startBeat)).not.toBe(0.1);
        expect(planStretchLoopFields(clip, { stretchMode: 'repitch', stretchRatio: 1 })).toEqual({});
    });

    it('scales loop geometry from the effective rate when a timestretch ratio changes', () => {
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0.7,
            endBeat: 4.7,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.1,
            audioLoopPassOriginBeat: 0.3,
            audioOffsetSeconds: 0,
            stretchMode: 'timestretch',
            stretchRatio: 1,
        });

        const fields = planStretchLoopFields(clip, { stretchMode: 'timestretch', stretchRatio: 0.5 });

        expect(fields.loopLength).toBeCloseTo(4, 9);
        expect(fields.loopOriginBeat).toBeCloseTo(-0.5, 9);
        expect(fields.audioLoopPassOriginBeat).toBeCloseTo(-0.1, 9);
    });

    it('scales the loop anchor of beat-offset-only audio when the source rate changes', () => {
        // Playback reads the loop anchor for one of these legacy clips. Scaling
        // only the length would move the phase the stretch is meant to preserve.
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 5,
            endBeat: 9,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetBeats: 1,
            stretchMode: 'timestretch',
            stretchRatio: 1,
        });

        const fields = planStretchLoopFields(clip, { stretchMode: 'timestretch', stretchRatio: 2 });

        expect(fields.loopLength).toBeCloseTo(2, 9);
        expect(fields.loopOriginBeat).toBeCloseTo(2.5, 9);
    });

    it('scales a retained ratio when a stretch mode starts using it', () => {
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0.7,
            endBeat: 4.7,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.1,
            audioLoopPassOriginBeat: 0.3,
            audioOffsetSeconds: 0,
            stretchMode: 'off',
            stretchRatio: 0.5,
        });

        const fields = planStretchLoopFields(clip, { stretchMode: 'timestretch', stretchRatio: 0.5 });

        expect(fields.loopLength).toBeCloseTo(4, 9);
        expect(fields.loopOriginBeat).toBeCloseTo(-0.5, 9);
        expect(fields.audioLoopPassOriginBeat).toBeCloseTo(-0.1, 9);
    });

    it('uses the bounded rate a stored ratio is played at', () => {
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: 100,
            audioOffsetSeconds: 0,
            stretchMode: 'off',
            stretchRatio: 200,
        });

        const fields = planStretchLoopFields(clip, { stretchMode: 'timestretch', stretchRatio: 200 });

        expect(fields.loopLength).toBe(1);
    });

    it('scales a loop-off audio pass origin without moving the restamped loop anchor', () => {
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0.7,
            endBeat: 4.7,
            loopEnabled: false,
            loopLength: 2,
            loopOriginBeat: 0.1,
            audioLoopPassOriginBeat: 0.3,
            audioOffsetSeconds: 0,
            stretchMode: 'repitch',
            stretchRatio: 1,
        });

        const fields = planStretchLoopFields(clip, { stretchMode: 'repitch', stretchRatio: 0.5 });

        expect(fields.loopLength).toBeCloseTo(4, 9);
        expect(fields.audioLoopPassOriginBeat).toBeCloseTo(-0.1, 9);
        expect(Object.hasOwn(fields, 'loopOriginBeat')).toBe(false);
    });

    it('keeps every loop field for MIDI or an audio source that does not stretch', () => {
        const midi = ClipDummy.create({
            type: 'midi',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0,
            stretchMode: 'repitch',
            stretchRatio: 1,
        });
        const stoppedAudio = ClipDummy.create({
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            loopEnabled: true,
            loopLength: 2,
            audioOffsetSeconds: 0,
            stretchMode: 'off',
            stretchRatio: 0.5,
        });

        expect(planStretchLoopFields(midi, { stretchMode: 'repitch', stretchRatio: 0.5 })).toEqual({});
        expect(planStretchLoopFields(stoppedAudio, { stretchMode: 'off', stretchRatio: 0.5 })).toEqual({});
    });
});
