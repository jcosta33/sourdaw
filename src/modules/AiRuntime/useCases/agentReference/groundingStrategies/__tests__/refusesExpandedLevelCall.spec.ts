import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../../models/ProjectContext';
import { getPromptClauses } from '../getPromptClauses';
import { maskProjectReferences } from '../maskProjectReferences';
import { refusesExpandedLevelCall } from '../refusesExpandedLevelCall';

type ProjectTrack = ProjectContext['tracks'][number];

function createTrack(id: string, name: string): ProjectTrack {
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
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    };
}

const vocals = createTrack('track-vocals', 'Vocals');
const drums = createTrack('track-drums', 'Drums');
const bass = createTrack('track-bass', 'Bass');
const keys = createTrack('track-keys', 'Keys');

const reverb = { ...createTrack('bus-reverb', 'Reverb'), kind: 'bus' as const };
const delay = { ...createTrack('bus-delay', 'Delay'), kind: 'bus' as const };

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
    tracks: [vocals, drums, bass, keys, reverb, delay],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const targetRules = [{ argument: 'trackId' }] as const;
const decibelLevelForms = ['absolute-decibel', 'relative-decibel'] as const;

function check(
    prompt: string,
    assertedArguments: Readonly<Record<string, unknown>>,
    options?: {
        decibelLevelForms?: readonly ('absolute-decibel' | 'relative-decibel')[];
        scopeIndex?: number;
        targetRules?: readonly { argument: string }[];
    }
) {
    const maskedPrompt = maskProjectReferences(prompt, context);
    const clauses = getPromptClauses(prompt, maskedPrompt);
    const scope = clauses[options?.scopeIndex ?? 0];
    if (!scope) {
        throw new Error(`Expected at least one clause for "${prompt}"`);
    }
    return refusesExpandedLevelCall({
        assertedArguments,
        clauses,
        context,
        decibelLevelForms: options?.decibelLevelForms ?? decibelLevelForms,
        prompt,
        scope,
        targetRules: options?.targetRules ?? targetRules,
    });
}

describe('refusesExpandedLevelCall', () => {
    it('returns false when the action has no decibel level forms', () => {
        expect(
            check(
                'set Vocals volume to 75%, Drums 60% louder',
                { trackId: drums.id, gain: 0.75 },
                {
                    decibelLevelForms: [],
                }
            )
        ).toBe(false);
    });

    it('returns false when the call target is missing or already named in the scope', () => {
        expect(check('set Vocals volume to 75%, Drums 60% louder', { gain: 0.75 })).toBe(false);
        expect(check('set Vocals volume to 75%, Drums 60% louder', { trackId: vocals.id, gain: 0.75 })).toBe(false);
    });

    it('returns false when no later clause names the target track', () => {
        expect(check('set Vocals volume to 75%, Keys muted', { trackId: drums.id, gain: 0.75 })).toBe(false);
    });

    it.each([
        'set Vocals volume to 75%, Drums 60% louder',
        'set Vocals volume to 75%, Drums 60% lower',
        'set Vocals volume to 75%, Drums 60% up',
        'set Vocals volume to 75%, Drums down 60%',
        'set Vocals volume to 75%, then reduce Drums by 60%',
        'set Vocals volume to 75%, Drums by 60%',
        'set Vocals volume to 75%, Drums 75% louder',
        'set Vocals volume to 75%, Drums by 75%',
        'set Vocals volume to 75%, 75% more on Drums',
        'set Vocals volume to 75%, Drums up 75%',
        'set Vocals volume to 75%, Drums +75%',
        'set Vocals volume to 75%, Drums louder',
        'set Vocals volume to 75%, reduce Drums',
        'set Vocals volume to 75%, Drums 60%',
        'set Vocals volume to 75%, Drums 75 % louder',
        "set Vocals volume to 75%, don't touch Keys, Drums 60% louder",
        'set Vocals volume to 75%. Drums 60% louder',
        'set Vocals volume to 75%. Gate thresholds: Vocals -40 dB, Drums -30 dB',
        'turn all tracks down 3 dB, Drums 60% louder',
    ])('refuses an absolute gain call for Drums in "%s"', (prompt) => {
        expect(check(prompt, { trackId: drums.id, gain: 0.75 })).toBe(true);
    });

    it('refuses a deltaDb or gainDb call when a later clause for the track disagrees', () => {
        expect(check('turn Vocals down 3 dB, Drums 60% louder', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums 3 dB louder', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums 6 dB lower', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums -3 dB louder', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums +3 dB lower', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals up 3 dB, Drums 3 dB lower', { trackId: drums.id, deltaDb: 3 })).toBe(true);
        expect(check('set Vocals to -6 dB, Drums -3 dB', { trackId: drums.id, gainDb: -6 })).toBe(true);
        expect(check('set Vocals to -6 dB, Drums 75%', { trackId: drums.id, gainDb: -6 })).toBe(true);
        expect(check('set Vocals to -3 dB, Drums 3 dB lower', { trackId: drums.id, gainDb: -3 })).toBe(true);
        expect(check('set Vocals to 3 dB, Drums +3 dB', { trackId: drums.id, gainDb: 3 })).toBe(true);
        expect(check('set Vocals to -3 dB, Drums -6 dB', { trackId: drums.id, gainDb: -3 })).toBe(true);
    });

    it('admits a deltaDb or gainDb call when the later clause states the matching figure and direction', () => {
        expect(check('turn Vocals down 3 dB, Drums 3 dB lower', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('turn Vocals down 3 dB, Drums -3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('turn Vocals up 3 dB, Drums 3 dB louder', { trackId: drums.id, deltaDb: 3 })).toBe(false);
        expect(check('turn Vocals up 3 dB, Drums +3 dB', { trackId: drums.id, deltaDb: 3 })).toBe(false);
        expect(check('set Vocals to -3 dB, Drums -3 dB', { trackId: drums.id, gainDb: -3 })).toBe(false);
    });

    it.each([
        ['set Vocals volume to 75%, plus Drums to 75% because Vocals peak at 90% and Drums at 80%', 0.75],
        ['set Vocals volume to 75%, plus Drums to 75% since Vocals peak at 90%', 0.75],
        ['set Vocals volume to 75%, plus Drums to 75%. Before this: Vocals 90%, Drums 80%', 0.75],
        ['set Vocals volume to 75%, plus Drums to 75%. Gate thresholds: Vocals -40 dB, Drums -30 dB', 0.75],
        ['set Vocals volume to 75%, plus Drums to 75 %', 0.75],
        ['set Vocals volume to 75%, Drums', 0.75],
    ])('admits matching percent or bare continuation in "%s"', (prompt, gain) => {
        expect(check(prompt, { trackId: drums.id, gain })).toBe(false);
    });

    it('stops a bulk-selector scope at a sentence period', () => {
        expect(
            check('turn all tracks down 3 dB. Gate thresholds: Vocals -40 dB, Drums -30 dB', {
                trackId: drums.id,
                deltaDb: -3,
            })
        ).toBe(false);
    });

    it('admits bare list items under a bulk selector', () => {
        expect(check('Turn down these tracks by 3 dB:\n- Vocals\n- Drums', { trackId: vocals.id, deltaDb: -3 })).toBe(
            false
        );
        expect(check('Turn down these tracks by 3 dB:\n- Vocals\n- Drums', { trackId: drums.id, deltaDb: -3 })).toBe(
            false
        );
    });

    it('ignores text before a trailing cause opener only after a number', () => {
        expect(check('set Vocals volume to 75%, because Drums 60% louder', { trackId: drums.id, gain: 0.75 })).toBe(
            true
        );
        expect(
            check('set Vocals volume to 75%, Drums 60% louder because Vocals is quiet', {
                trackId: drums.id,
                gain: 0.75,
            })
        ).toBe(true);
        expect(check('set Vocals volume to 75%, Drums since 60%', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('set Vocals volume to 75%, Drums because 60%', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('set Vocals volume to 75%, Drums since 60% louder', { trackId: drums.id, gain: 0.75 })).toBe(true);
    });

    it('inspects pre-scope clauses symmetrically', () => {
        expect(
            check('Drums 60% louder, set Vocals volume to 75%', { trackId: drums.id, gain: 0.75 }, { scopeIndex: 1 })
        ).toBe(true);
        expect(
            check('60% on Drums, set Vocals volume to 75%', { trackId: drums.id, gain: 0.75 }, { scopeIndex: 1 })
        ).toBe(true);
        expect(
            check(
                'Gate thresholds: Vocals -40 dB, Drums -30 dB. lower all tracks by 3 dB',
                { trackId: drums.id, deltaDb: -3 },
                { scopeIndex: 2 }
            )
        ).toBe(false);
    });

    it('walks multiple clauses naming the same track and respects cause and sentence boundaries', () => {
        expect(
            check('set Vocals volume to 75%, Drums and Bass, Drums 60% louder', { trackId: drums.id, gain: 0.75 })
        ).toBe(true);
        expect(check('set Vocals volume to 75%, Drums, then Drums 60% louder', { trackId: drums.id, gain: 0.75 })).toBe(
            true
        );
        expect(
            check('set Vocals volume to 75%, plus Drums to 75% because Vocals peak at 90%, Drums 60% louder', {
                trackId: drums.id,
                gain: 0.75,
            })
        ).toBe(true);
        expect(
            check('set Vocals volume to 75%, plus Drums to 75% because Vocals peak at 90% and Drums at 80%', {
                trackId: drums.id,
                gain: 0.75,
            })
        ).toBe(false);
        expect(
            check('set Vocals volume to 75%, plus Drums to 75%. Before this: Vocals 90%, Drums 80%', {
                trackId: drums.id,
                gain: 0.75,
            })
        ).toBe(false);
        expect(
            check('set Vocals volume to 75%, plus Drums to 75%, Drums 60% louder', {
                trackId: drums.id,
                gain: 0.75,
            })
        ).toBe(true);
    });

    it('rejects absolute and source decibel connectors for deltaDb calls', () => {
        expect(check('turn Vocals down 3 dB, Drums to -3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums at -3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals up 3 dB, set Drums to +3 dB', { trackId: drums.id, deltaDb: 3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums from -3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums 3 dB lower', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('turn Vocals down 3 dB, Drums -3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(false);
    });

    it('rejects multiple figures in the target clause and zero deltaDb', () => {
        expect(check('set Vocals volume to 75%, Drums 75% or 60%', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('turn Vocals down 3 dB, Drums 0 dB lower', { trackId: drums.id, deltaDb: 0 })).toBe(true);
    });

    it('checks every target rule and send level argument name', () => {
        const sendRules = [{ argument: 'trackId' }, { argument: 'busId' }] as const;
        expect(
            check(
                'set send from Vocals to Reverb to -6 dB, Delay to -6 dB',
                { trackId: vocals.id, busId: delay.id, levelDb: -6 },
                { targetRules: sendRules }
            )
        ).toBe(false);
        expect(
            check(
                'set send from Vocals to Reverb to -6 dB, Drums to -12 dB',
                { trackId: drums.id, busId: reverb.id, levelDb: -6 },
                { targetRules: sendRules }
            )
        ).toBe(true);
    });

    it('isolates pre-scope and post-scope scan states and reads bulk scope before cause opener', () => {
        expect(
            check(
                'Drums 75%. set Vocals volume to 75%, Drums 60% louder',
                { trackId: drums.id, gain: 0.75 },
                {
                    scopeIndex: 1,
                }
            )
        ).toBe(true);
        expect(
            check(
                'Drums 75%. Drums 60% louder. set Vocals volume to 75%',
                { trackId: drums.id, gain: 0.75 },
                {
                    scopeIndex: 2,
                }
            )
        ).toBe(true);
        expect(
            check(
                'Intro done. turn all tracks down 3 dB because the mix peaks at 90% and Drums at 80%',
                { trackId: drums.id, deltaDb: -3 },
                { scopeIndex: 1 }
            )
        ).toBe(false);
        expect(
            check(
                'turn all tracks down 3 dB because Vocals peak at 90%. Gate thresholds: Vocals -40 dB, Drums -30 dB',
                { trackId: drums.id, deltaDb: -3 }
            )
        ).toBe(false);
        expect(
            check(
                'set Drums to 75% because Vocals peak at 90% and Drums at 80%, set Vocals volume to 75%',
                { trackId: drums.id, gain: 0.75 },
                { scopeIndex: 2 }
            )
        ).toBe(false);
    });

    it('recognizes hotter, attenuate, dip, and duck directional cues', () => {
        expect(check('turn Vocals up 3 dB, Drums 3 dB hotter', { trackId: drums.id, deltaDb: 3 })).toBe(false);
        expect(check('turn Vocals down 3 dB, Drums 3 dB hotter', { trackId: drums.id, deltaDb: -3 })).toBe(true);
        expect(check('turn Vocals down 3 dB, attenuate Drums 3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('turn Vocals down 3 dB, dip Drums 3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('turn Vocals down 3 dB, duck Drums 3 dB', { trackId: drums.id, deltaDb: -3 })).toBe(false);
        expect(check('set Vocals volume to 75%, Drums 75% hotter', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('set Vocals volume to 75%, attenuate Drums', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('set Vocals volume to 75%, dip Drums', { trackId: drums.id, gain: 0.75 })).toBe(true);
        expect(check('set Vocals volume to 75%, duck Drums', { trackId: drums.id, gain: 0.75 })).toBe(true);
    });
});
