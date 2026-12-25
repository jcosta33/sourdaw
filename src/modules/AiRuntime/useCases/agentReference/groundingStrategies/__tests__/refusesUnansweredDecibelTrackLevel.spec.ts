import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../../models/ProjectContext';
import { getPromptClauses } from '../getPromptClauses';
import { maskProjectReferences } from '../maskProjectReferences';
import { refusesUnansweredDecibelTrackLevel } from '../refusesUnansweredDecibelTrackLevel';

type ProjectTrack = ProjectContext['tracks'][number];

function createTrack(id: string, name: string, kind: ProjectTrack['kind'] = 'audio'): ProjectTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: kind === 'master' ? 'hw_out' : 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    };
}

const vocals = createTrack('track-vocals', 'Vocals');
const bass = createTrack('track-bass', 'Bass');
const drums = createTrack('track-drums', 'Drums');
const keys = createTrack('track-keys', 'Keys', 'midi');
const reverb = createTrack('bus-reverb', 'Reverb', 'bus');
const master = createTrack('master', 'Master', 'master');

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
    tracks: [vocals, bass, drums, keys, reverb, master],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function check(
    prompt: string,
    calls: readonly Readonly<Record<string, unknown>>[],
    options?: {
        actionName?: string;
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
    return refusesUnansweredDecibelTrackLevel({
        actionName: options?.actionName ?? 'setTrackGain',
        calls,
        clauses,
        context,
        decibelLevelForms: options?.decibelLevelForms ?? ['absolute-decibel', 'relative-decibel'],
        prompt,
        scope,
        targetRules: options?.targetRules ?? [{ argument: 'trackId' }],
    });
}

describe('refusesUnansweredDecibelTrackLevel', () => {
    it.each([
        ['-3 dB on Drums then set the volume to 75% for Vocals; 75% for Bass', 1],
        ['set Drums to -6 dB; set the volume to 35% on Vocals and 35% on Keys', 1],
        ['+3 dB on Drums then set the volume to 75% for Vocals; 75% for Bass', 1],
        ['Drums down 3 dB then set the volume to 75% for Vocals; 75% for Bass', 1],
        ['set the volume to 75% for Vocals; 75% for Bass; -3 dB on Drums', 0],
        ['set the volume to 75% for Vocals; 75% for Bass; set Drums to -6 dB', 0],
        ['set the volume to 75% for Vocals; 75% for Bass; +3 dB on Drums', 0],
        ['set the volume to 75% for Vocals; 75% for Bass; Drums down 3 dB', 0],
    ])('refuses multi-call percent scope beside unanswered decibel clause in "%s"', (prompt, scopeIndex) => {
        expect(
            check(
                prompt,
                [
                    { trackId: vocals.id, gain: 0.75 },
                    { trackId: bass.id, gain: 0.75 },
                ],
                { scopeIndex }
            )
        ).toBe(true);
    });

    it.each([
        ['-3 dB on Drums then set the volume to 75% for Vocals', 1],
        ['set the volume to 75% for Vocals; -3 dB on Drums', 0],
    ])('refuses single-call percent scope beside unanswered decibel clause in "%s"', (prompt, scopeIndex) => {
        expect(check(prompt, [{ trackId: vocals.id, gain: 0.75 }], { scopeIndex })).toBe(true);
    });

    it('refuses a decibel clause after a semicolon ends a non-fader list header', () => {
        expect(
            check(
                'Gate thresholds: Vocals -40 dB; set Drums to -6 dB; set the volume to 75% for Vocals',
                [{ trackId: vocals.id, gain: 0.75 }],
                { scopeIndex: 2 }
            )
        ).toBe(true);
    });

    it('does not refuse when actionName is not setTrackGain or decibelLevelForms is empty', () => {
        expect(
            check('-3 dB on Drums then add send from Vocals to Reverb', [{ trackId: vocals.id, busId: reverb.id }], {
                actionName: 'addSend',
                scopeIndex: 1,
                targetRules: [{ argument: 'trackId' }, { argument: 'busId' }],
            })
        ).toBe(false);
        expect(
            check('-3 dB on Drums then set the volume to 75% for Vocals', [{ trackId: vocals.id, gain: 0.75 }], {
                decibelLevelForms: [],
                scopeIndex: 1,
            })
        ).toBe(false);
    });

    it('does not refuse when the named track is already answered by calls', () => {
        expect(
            check(
                'set Drums to -6 dB; set the volume to 75% for Vocals',
                [
                    { trackId: drums.id, gainDb: -6 },
                    { trackId: vocals.id, gain: 0.75 },
                ],
                { scopeIndex: 1 }
            )
        ).toBe(false);
    });

    it.each([
        ['set the master to -3 dB; set the volume to 75% for Vocals', 1],
        ['set Drums send to Reverb to -6 dB; set the volume to 75% for Vocals', 1],
        ['keep Drums at -6 dB; set the volume to 75% for Vocals', 1],
        ['leave Drums at -3 dB; set the volume to 75% for Vocals', 1],
        ['set the volume to 75% for Vocals; 75% for Bass because Drums peaks at -3 dB', 0],
        ['set the volume to 75% for Vocals; because Drums peaks at -3 dB and Keys at -2 dB', 0],
        ['set the volume to 75% for Vocals; since Drums peaks at -3 dB', 0],
        ['set the volume to 75% for Vocals; as Drums peaks at -3 dB', 0],
        ['cut Drums at 200 Hz by 3 dB; set the volume to 75% for Vocals', 1],
        ['Gate thresholds: Vocals -40 dB, Keys -30 dB. set the volume to 75% for Vocals', 2],
        ['set the volume to 75% for Vocals. Gate thresholds: Drums -40 dB, Keys -30 dB', 0],
        ['set the volume to 75% for Vocals; 75% for Bass; Drums true peak below -1 dBTP', 0],
        ['set the volume to 75% for Vocals; 75% for Bass; Drums loudness -14 LUFS', 0],
        ['set the volume to 75% for Vocals; 75% for Bass', 0],
    ])('does not refuse non-fader, protected, cause, metric, or pure percent clauses in "%s"', (prompt, scopeIndex) => {
        expect(
            check(
                prompt,
                [
                    { trackId: vocals.id, gain: 0.75 },
                    { trackId: bass.id, gain: 0.75 },
                ],
                { scopeIndex }
            )
        ).toBe(false);
    });

    it('stops a bulk-selector scope at a sentence period', () => {
        expect(
            check(
                'set Drums to -6 dB. lower all tracks by 3 dB',
                [
                    { trackId: vocals.id, deltaDb: -3 },
                    { trackId: bass.id, deltaDb: -3 },
                ],
                { scopeIndex: 1 }
            )
        ).toBe(false);
    });
});
