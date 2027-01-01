import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Clip, createTrack, type Track } from '../../../models/Track';
import { clipHasNotesBeforeOffset } from '../clipHasNotesBeforeOffset';
import { planMidiSlip } from '../planMidiSlip';
import { planStartTrim } from '../planStartTrim';
import { projectClipFields } from '../projectClipFields';
import { trimmedStartBeat } from '../trimmedStartBeat';

function trackWith(...clips: Clip[]): Track {
    return { ...createTrack({ id: 'track-1', kind: 'audio', name: 'T' }), clips };
}

describe('projectClipFields', () => {
    it('projects mute, lock and colour onto the named clip only', () => {
        const target = ClipDummy.create({ id: 'c1' });
        const bystander = ClipDummy.create({ id: 'c2' });
        const projected = trackWith(target, bystander);

        projectClipFields({ type: 'muteClip', payload: { clipId: 'c1', muted: true } }, projected);
        projectClipFields({ type: 'lockClip', payload: { clipId: 'c1', locked: true } }, projected);
        projectClipFields({ type: 'setClipColor', payload: { clipId: 'c1', color: '#123456' } }, projected);

        expect(target).toMatchObject({ muted: true, locked: true, color: '#123456' });
        expect(bystander).toMatchObject({ muted: false, locked: false, color: '#ff0000' });
    });

    it('projects setClipFollowAction and deletes the own followAction key when cleared with null', () => {
        const target = ClipDummy.create({ id: 'c1' });
        const bystander = ClipDummy.create({ id: 'c2', followAction: 'play_next' });
        const projected = trackWith(target, bystander);

        projectClipFields({ type: 'setClipFollowAction', payload: { clipId: 'c1', followAction: 'stop' } }, projected);
        expect(target.followAction).toBe('stop');
        expect(bystander.followAction).toBe('play_next');

        projectClipFields({ type: 'setClipFollowAction', payload: { clipId: 'c1', followAction: null } }, projected);
        expect(target.followAction).toBeUndefined();
        expect(Object.hasOwn(target, 'followAction')).toBe(false);
        expect(bystander.followAction).toBe('play_next');
    });

    it('leaves the track alone when mute, lock, colour or fade name a clip it does not hold', () => {
        const clip = ClipDummy.create({ id: 'c1' });
        const projected = trackWith(clip);
        const before = structuredClone(projected);

        projectClipFields({ type: 'muteClip', payload: { clipId: 'x', muted: true } }, projected);
        projectClipFields({ type: 'lockClip', payload: { clipId: 'x', locked: true } }, projected);
        projectClipFields({ type: 'setClipColor', payload: { clipId: 'x', color: '#123456' } }, projected);
        projectClipFields(
            { type: 'setClipFade', payload: { clipId: 'x', fadeInBeats: 1, fadeOutBeats: 1 } },
            projected
        );

        expect(projected).toEqual(before);
    });

    it('projects an audio fade clamped at zero and skips a MIDI clip', () => {
        const audio = ClipDummy.create({ id: 'a', type: 'audio' });
        const midi = ClipDummy.create({ id: 'm', type: 'midi' });
        const projected = trackWith(audio, midi);

        projectClipFields(
            { type: 'setClipFade', payload: { clipId: 'a', fadeInBeats: -2, fadeOutBeats: 1.5 } },
            projected
        );
        projectClipFields(
            { type: 'setClipFade', payload: { clipId: 'm', fadeInBeats: 1, fadeOutBeats: 1 } },
            projected
        );

        expect(projected.clips[0]).toMatchObject({ fadeInBeats: 0, fadeOutBeats: 1.5 });
        expect(projected.clips[1]).toMatchObject({ fadeInBeats: 0, fadeOutBeats: 0 });
    });

    it('projects a clip end only when it is finite and after the start', () => {
        const clip = ClipDummy.create({ id: 'c1', startBeat: 2, endBeat: 6 });
        const projected = trackWith(clip);

        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: Number.NaN } }, projected);
        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 2 } }, projected);
        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'missing', newEndBeat: 9 } }, projected);
        expect(clip.endBeat).toBe(6);

        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 5 } }, projected);
        expect(clip.endBeat).toBe(5);
    });

    it('projects the length and anchor an end trim writes on a looped clip that stored neither', () => {
        const clip = ClipDummy.create({ id: 'c1', startBeat: 8, endBeat: 12, loopEnabled: true });
        const saved = structuredClone(clip);
        const projected = trackWith(clip);

        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 16 } }, projected);

        expect(clip).toStrictEqual({ ...saved, endBeat: 16, loopLength: 4, loopOriginBeat: 8 });
    });

    it('leaves loop fields unchanged when a recorded no-loopChange trim is projected as replay', () => {
        const clip = ClipDummy.create({ id: 'c1', startBeat: 8, endBeat: 12, loopEnabled: true });
        const saved = structuredClone(clip);
        const projected = trackWith(clip);

        projectClipFields({ type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 16 } }, projected, {
            replaysRecordedHistory: true,
        });

        expect(clip).toStrictEqual({ ...saved, endBeat: 16 });
    });

    it('keeps a recorded keyless leftward MIDI start trim anchorless but still mints a fresh one', () => {
        const recorded = ClipDummy.create({
            id: 'recorded',
            type: 'midi',
            startBeat: 6,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
        });
        const fresh = ClipDummy.create({
            id: 'fresh',
            type: 'midi',
            startBeat: 6,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
        });
        const projected = trackWith(recorded, fresh);

        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'recorded', newStartBeat: 4 } }, projected, {
            replaysRecordedHistory: true,
        });
        const recordedClip = projected.clips.find((clip) => clip.id === 'recorded');
        if (!recordedClip) {
            throw new Error('Expected projected recorded clip');
        }
        expect(recordedClip).toMatchObject({ startBeat: 4, loopEnabled: true });
        expect(Object.hasOwn(recordedClip, 'loopOriginBeat')).toBe(false);

        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'fresh', newStartBeat: 4 } }, projected);
        const freshClip = projected.clips.find((clip) => clip.id === 'fresh');
        expect(freshClip).toMatchObject({ startBeat: 4, loopOriginBeat: 6 });
    });

    it('projects a nudge with its anchors and drops an anchor the plan no longer carries', () => {
        const anchored = ClipDummy.create({
            id: 'c1',
            startBeat: 2,
            endBeat: 6,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 3,
        });
        const projected = trackWith(anchored);

        projectClipFields({ type: 'nudgeClip', payload: { clipId: 'c1', beats: 1 } }, projected);
        expect(anchored).toMatchObject({
            startBeat: 3,
            endBeat: 7,
            loopOriginBeat: 2,
            audioLoopPassOriginBeat: 4,
        });

        projectClipFields(
            { type: 'nudgeClip', payload: { clipId: 'c1', beats: 0, placement: { startBeat: 5, endBeat: 9 } } },
            projected
        );
        expect(anchored.startBeat).toBe(5);
        expect(Object.hasOwn(anchored, 'loopOriginBeat')).toBe(false);
        expect(Object.hasOwn(anchored, 'audioLoopPassOriginBeat')).toBe(false);
    });

    it('leaves the track alone when a nudge names a clip it does not hold', () => {
        const projected = trackWith(ClipDummy.create({ id: 'c1', startBeat: 2, endBeat: 6 }));
        const before = structuredClone(projected);

        projectClipFields({ type: 'nudgeClip', payload: { clipId: 'missing', beats: 1 } }, projected);

        expect(projected).toEqual(before);
    });

    it('projects only a finite MIDI slip and skips an audio slip or an unknown clip', () => {
        const midi = ClipDummy.create({ id: 'm', type: 'midi', midiOffsetBeats: 0 });
        const projected = trackWith(midi);

        projectClipFields(
            { type: 'slipClipContent', payload: { clipId: 'm', clipType: 'audio', offset: 1 } },
            projected
        );
        projectClipFields(
            { type: 'slipClipContent', payload: { clipId: 'm', clipType: 'midi', offset: Number.NaN } },
            projected
        );
        projectClipFields(
            { type: 'slipClipContent', payload: { clipId: 'x', clipType: 'midi', offset: 1 } },
            projected
        );
        expect(midi.midiOffsetBeats).toBe(0);

        projectClipFields(
            { type: 'slipClipContent', payload: { clipId: 'm', clipType: 'midi', offset: 1 } },
            projected
        );
        expect(projected.clips[0]?.midiOffsetBeats).toBe(1);
    });

    it('projects a fresh MIDI slip wrapped into the loop and counter-shifts loopOriginBeat', () => {
        const looped = ClipDummy.create({
            id: 'm',
            type: 'midi',
            startBeat: 8,
            endBeat: 24,
            loopEnabled: true,
            loopLength: 8,
            loopOriginBeat: 8,
            midiOffsetBeats: 0,
        });
        const projected = trackWith(looped);

        projectClipFields(
            { type: 'slipClipContent', payload: { clipId: 'm', clipType: 'midi', offset: 10 } },
            projected
        );

        expect(projected.clips[0]?.midiOffsetBeats).toBe(2);
        expect(projected.clips[0]?.loopOriginBeat).toBe(6);

        projectClipFields(
            {
                type: 'slipClipContent',
                payload: { clipId: 'm', clipType: 'midi', offset: 0, rowLiftBeats: 0, loopOriginBeat: null },
            },
            projected
        );
        expect(projected.clips[0]?.midiOffsetBeats).toBe(0);
        expect(Object.hasOwn(projected.clips[0]!, 'loopOriginBeat')).toBe(false);
    });

    it('plans the offset a start trim leaves, wrapped into the loop, or no plan when the head cannot move', () => {
        const looped = ClipDummy.create({
            type: 'midi',
            startBeat: 0,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 8,
            midiOffsetBeats: 0,
        });

        expect(planStartTrim(looped, 10)).toMatchObject({ clip: { midiOffsetBeats: 2 } });
        expect(planStartTrim(looped, 16)).toBeNull();
        expect(planStartTrim(looped, Number.NaN)).toBeNull();
    });

    it('plans the anchor a start trim leaves: minted, kept, restored exactly, or no plan when the head cannot move', () => {
        const looped = ClipDummy.create({ type: 'midi', startBeat: 1, endBeat: 9, loopEnabled: true });
        const anchored = ClipDummy.create({ type: 'midi', startBeat: 1, endBeat: 9, loopOriginBeat: 0.5 });
        const flat = ClipDummy.create({ type: 'midi', startBeat: 1, endBeat: 9, loopEnabled: false });
        const planWithNotes = (clip: Clip, newStartBeat: number, anchorBeat?: number | null) =>
            planStartTrim(clip, newStartBeat, {
                anchorBeat,
                hasNotesBeforeOffset: clipHasNotesBeforeOffset(clip, Math.max(0, newStartBeat)),
            });

        expect(planWithNotes(looped, 3)).toMatchObject({ clip: { loopOriginBeat: 1 } });
        expect(planWithNotes(anchored, 3)).toMatchObject({ clip: { loopOriginBeat: 0.5 } });
        const flatPlan = planWithNotes(flat, 3);
        if (flatPlan === null || flatPlan === 'refused') {
            throw new Error('Expected a flat start trim plan');
        }
        expect(flatPlan.clip.loopOriginBeat ?? null).toBeNull();
        const clearedLoop = planWithNotes(looped, 3, null);
        if (clearedLoop === null || clearedLoop === 'refused') {
            throw new Error('Expected a cleared start trim plan');
        }
        expect(clearedLoop.clip.loopOriginBeat ?? null).toBeNull();
        expect(planWithNotes(flat, 3, 0.25)).toMatchObject({ clip: { loopOriginBeat: 0.25 } });
        expect(planWithNotes(anchored, 9)).toBeNull();
        expect(planWithNotes(anchored, Number.NaN)).toBeNull();
    });

    it('wraps a fresh slip into the loop and restores a recorded one verbatim', () => {
        const looped = ClipDummy.create({ type: 'midi', startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 8 });

        const fresh = planMidiSlip(looped, 10);
        const restored = planMidiSlip(looped, 10, { rowLiftBeats: 0 });
        expect(fresh !== 'refused' ? fresh.clip.midiOffsetBeats : undefined).toBe(2);
        expect(restored !== 'refused' ? restored.clip.midiOffsetBeats : undefined).toBe(10);
    });

    it('reads the head a start trim leaves and keeps the head when the trim is not finite or planned', () => {
        const clip = ClipDummy.create({ type: 'midi', startBeat: 2, endBeat: 8, midiOffsetBeats: 0 });

        expect(trimmedStartBeat(clip, 4)).toBe(4);
        expect(trimmedStartBeat(clip, Number.NaN)).toBe(2);
        expect(trimmedStartBeat(clip, 8)).toBe(2);
        expect(trimmedStartBeat({ ...clip, midiOffsetBeats: Number.POSITIVE_INFINITY }, 4)).toBe(2);
    });

    it('projects a MIDI start trim and skips an audio clip, a missing clip and a non-finite start', () => {
        const midi = ClipDummy.create({ id: 'm', type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 0 });
        const audio = ClipDummy.create({ id: 'a', type: 'audio', startBeat: 0, endBeat: 8 });
        const projected = trackWith(midi, audio);

        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'a', newStartBeat: 2 } }, projected);
        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'x', newStartBeat: 2 } }, projected);
        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'm', newStartBeat: Number.NaN } }, projected);
        expect(projected.clips[1]?.startBeat).toBe(0);
        expect(projected.clips[0]).toMatchObject({ startBeat: 0, midiOffsetBeats: 0 });

        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'm', newStartBeat: 2 } }, projected);
        expect(projected.clips[0]).toMatchObject({ startBeat: 2, midiOffsetBeats: 2 });
    });

    it('projects a MIDI start trim with the applied loop anchor before the requested anchor', () => {
        const applied = ClipDummy.create({ id: 'applied', type: 'midi', startBeat: 1, endBeat: 9 });
        const zero = ClipDummy.create({ id: 'zero', type: 'midi', startBeat: 1, endBeat: 9 });
        const fallback = ClipDummy.create({ id: 'fallback', type: 'midi', startBeat: 1, endBeat: 9 });
        const cleared = ClipDummy.create({
            id: 'cleared',
            type: 'midi',
            startBeat: 1,
            endBeat: 9,
            loopOriginBeat: 0.5,
        });
        const projected = trackWith(applied, zero, fallback, cleared);

        projectClipFields(
            {
                type: 'trimClipStart',
                payload: {
                    clipId: applied.id,
                    newStartBeat: 3,
                    loopOriginBeat: 0.25,
                    appliedLoopOriginBeat: 0.75,
                },
            },
            projected
        );
        projectClipFields(
            {
                type: 'trimClipStart',
                payload: {
                    clipId: zero.id,
                    newStartBeat: 3,
                    loopOriginBeat: 0.25,
                    appliedLoopOriginBeat: 0,
                },
            },
            projected
        );
        projectClipFields(
            {
                type: 'trimClipStart',
                payload: { clipId: fallback.id, newStartBeat: 3, loopOriginBeat: 0.25 },
            },
            projected
        );
        projectClipFields(
            {
                type: 'trimClipStart',
                payload: {
                    clipId: cleared.id,
                    newStartBeat: 3,
                    loopOriginBeat: 0.25,
                    appliedLoopOriginBeat: null,
                },
            },
            projected
        );

        expect(projected.clips.map((clip) => clip.loopOriginBeat)).toEqual([0.75, 0, 0.25, undefined]);
        expect(projected.clips.map((clip) => Object.hasOwn(clip, 'loopOriginBeat'))).toEqual([true, true, true, false]);
    });

    it('projects the same null-aware offset restoration as the trim plan', () => {
        const midi = ClipDummy.create({
            id: 'm',
            type: 'midi',
            startBeat: 2,
            endBeat: 8,
            audioOffsetBeats: 2,
            midiOffsetBeats: 2,
        });
        const projected = trackWith(midi);
        const action = {
            type: 'trimClipStart' as const,
            payload: {
                clipId: 'm',
                newStartBeat: 0,
                audioOffsetBeats: null,
                midiOffsetBeats: null,
            },
        };
        const plan = planStartTrim(structuredClone(midi), 0, { audioOffsetBeats: null, midiOffsetBeats: null });

        projectClipFields(action, projected);

        expect(plan).not.toBeNull();
        expect(plan).not.toBe('refused');
        expect(projected.clips[0]).toEqual(plan !== null && plan !== 'refused' ? plan.clip : undefined);
        expect(Object.hasOwn(projected.clips[0]!, 'audioOffsetBeats')).toBe(false);
        expect(Object.hasOwn(projected.clips[0]!, 'midiOffsetBeats')).toBe(false);
    });

    it('leaves a MIDI clip alone when its start trim is refused or plans nothing', () => {
        const midi = ClipDummy.create({
            id: 'm',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            midiOffsetBeats: Number.POSITIVE_INFINITY,
        });
        const projected = trackWith(midi);
        const before = structuredClone(projected);

        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'm', newStartBeat: 2 } }, projected);
        projectClipFields({ type: 'trimClipStart', payload: { clipId: 'm', newStartBeat: 9 } }, projected);

        expect(projected).toEqual(before);
    });

    it('projects linear, dB, and delta dB clip gains clamped to the writer range', () => {
        const clip = ClipDummy.create({ id: 'c1', gain: 1 });
        const bystander = ClipDummy.create({ id: 'c2', gain: 0.7 });
        const projected = trackWith(clip, bystander);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } }, projected);
        expect(clip.gain).toBe(0.5);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', deltaDb: 6 } }, projected);
        expect(clip.gain).toBeCloseTo(0.5 * 10 ** (6 / 20), 6);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', gain: 5 } }, projected);
        expect(clip.gain).toBe(2);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', gain: -1 } }, projected);
        expect(clip.gain).toBe(0);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', gainDb: -6 } }, projected);
        expect(clip.gain).toBeCloseTo(10 ** (-6 / 20), 6);

        const beforeRefusal = clip.gain;
        projectClipFields({ type: 'setClipGain', payload: { clipId: 'c1', gainDb: -100 } }, projected);
        expect(clip.gain).toBe(beforeRefusal);

        projectClipFields({ type: 'setClipGain', payload: { clipId: 'missing', gain: 0.2 } }, projected);
        expect(bystander.gain).toBe(0.7);
    });
});
