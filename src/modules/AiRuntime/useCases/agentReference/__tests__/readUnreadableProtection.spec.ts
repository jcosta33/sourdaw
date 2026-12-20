import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readExplicitProtections } from '../readExplicitProtections';
import { unreadableProtection } from '../readUnreadableProtection';

function createTrack(id: string, name: string): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
    };
}

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 16,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [createTrack('track-bass', 'Bass'), createTrack('track-vocals', 'Vocals')],
    markers: [],
    sections: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
    vcaGroups: [],
};
const noTracks: ProjectContext = { ...context, tracks: [] };

const HELD_REMEDY = 'Name each track to leave alone, for example "keep <track name> unchanged"';

describe('unreadableProtection.describe', () => {
    it('states an unresolved reference before an unread held clause', () => {
        const read = readExplicitProtections('leave the first track alone and keep the Vocals locked', noTracks);

        expect(read.unresolved).toEqual(['first track']);
        expect(read.unreadHeldClauses).toEqual(['keep the Vocals locked']);
        expect(unreadableProtection.describe(read)).toBe(
            'Protection names "first track", which resolves to no track, clip, device or group, so the request is refused'
        );
    });

    it('states an unread held clause, singular, when nothing is unresolved', () => {
        const read = readExplicitProtections('turn the Vocals down 3 dB and keep the Vocals locked for me', context);

        expect(unreadableProtection.describe(read)).toBe(
            `Could not tell which tracks the protection "keep the Vocals locked" keeps unchanged, so the request is refused. ${HELD_REMEDY}`
        );
    });

    it('is null when the protection reads', () => {
        const read = readExplicitProtections('turn Vocals down 3 dB and keep Bass unchanged', context);

        expect(unreadableProtection.describe(read)).toBeNull();
    });
});

describe('unreadableProtection.readRefinementClarification', () => {
    it('asks about an unread mark first', () => {
        expect(unreadableProtection.readRefinementClarification('mute Bass 🚫', context, [])).toEqual({
            reason: 'The refinement holds a mark its clause grammar does not read.',
            questions: ['What does "🚫" in "mute Bass 🚫" mean? Restate the change in words, without it.'],
        });
    });

    it('asks which tracks stay unchanged for an unread held clause', () => {
        expect(
            unreadableProtection.readRefinementClarification(
                'turn the Vocals down 3 dB and keep the Vocals locked for me',
                context,
                []
            )
        ).toEqual({
            reason: 'Could not tell which tracks the protection "keep the Vocals locked" keeps unchanged, so the request needs clarifying',
            questions: [`Which tracks should stay unchanged? ${HELD_REMEDY}`],
        });
    });

    it('asks about the mark, not the held clause, when a prompt holds both', () => {
        const prompt = 'mute Bass 🚫 and keep the Vocals locked for me';

        expect(readExplicitProtections(prompt, context).unreadHeldClauses).toEqual(['keep the Vocals locked']);
        expect(unreadableProtection.readRefinementClarification(prompt, context, [])).toEqual({
            reason: 'The refinement holds a mark its clause grammar does not read.',
            questions: ['What does "🚫" in "mute Bass 🚫" mean? Restate the change in words, without it.'],
        });
    });

    it('asks nothing when neither is present', () => {
        expect(unreadableProtection.readRefinementClarification('turn Vocals down 2 dB', context, [])).toBeNull();
    });
});
