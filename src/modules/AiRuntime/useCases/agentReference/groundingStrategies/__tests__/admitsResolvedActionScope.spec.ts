import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../../models/ProjectContext';
import { admitsResolvedActionScope } from '../admitsResolvedActionScope';
import { getPromptClauses } from '../getPromptClauses';
import { maskProjectReferences } from '../maskProjectReferences';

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
const reverb = createTrack('bus-reverb', 'Reverb', 'bus');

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
    tracks: [vocals, drums, reverb],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function admits(
    prompt: string,
    calls: readonly Readonly<Record<string, unknown>>[],
    options?: {
        actionName?: string;
        appliesOneScopeToExpansion?: boolean;
        continuationStarts?: readonly number[];
        decibelLevelForms?: readonly ('absolute-decibel' | 'relative-decibel')[];
        referenceSlots?: number;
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
    const selectedScope = {
        ...scope,
        continuationStarts: options?.continuationStarts,
        directional: false,
        matchedIntentPhrase: '',
        referenceSlots: options?.referenceSlots,
    };
    return admitsResolvedActionScope({
        actionName: options?.actionName ?? 'setTrackGain',
        appliesOneScopeToExpansion: options?.appliesOneScopeToExpansion ?? true,
        assertedArguments: calls[0] ?? {},
        calls,
        clauses,
        context,
        decibelLevelForms: options?.decibelLevelForms ?? ['absolute-decibel', 'relative-decibel'],
        prompt,
        scopes: [selectedScope],
        selectedScope,
        targetRules: options?.targetRules ?? [{ argument: 'trackId' }],
    });
}

describe('admitsResolvedActionScope single-scope level uniformity', () => {
    it('admits expanded calls that all omit optional level arguments (e.g. addSend)', () => {
        expect(
            admits(
                'add send to Reverb on all tracks',
                [
                    { trackId: vocals.id, busId: reverb.id },
                    { trackId: drums.id, busId: reverb.id },
                ],
                { targetRules: [{ argument: 'trackId' }, { argument: 'busId' }] }
            )
        ).toBe(true);
    });

    it('refuses when one expanded call omits a level key that another call specifies', () => {
        expect(
            admits(
                'add send to Reverb on all tracks',
                [
                    { trackId: vocals.id, busId: reverb.id, level: 0.5 },
                    { trackId: drums.id, busId: reverb.id },
                ],
                { targetRules: [{ argument: 'trackId' }, { argument: 'busId' }] }
            )
        ).toBe(false);
    });

    it('refuses when expanded calls use different level keys or values outside tolerance', () => {
        expect(
            admits('turn all tracks down 3 dB', [
                { trackId: vocals.id, deltaDb: -3 },
                { trackId: drums.id, gain: 0.6 },
            ])
        ).toBe(false);
        expect(
            admits('set all tracks to 75%', [
                { trackId: vocals.id, gain: 0.75 },
                { trackId: drums.id, gain: 0.750002 },
            ])
        ).toBe(false);
        expect(
            admits('set all tracks to 75%', [
                { trackId: vocals.id, gain: 0.75 },
                { trackId: drums.id, gain: '0.75' },
            ])
        ).toBe(false);
    });

    it('admits expanded calls whose finite level values match within tolerance', () => {
        expect(
            admits('set all tracks to 75%', [
                { trackId: vocals.id, gain: 0.75 },
                { trackId: drums.id, gain: 0.7500005 },
            ])
        ).toBe(true);
    });

    it('skips the uniformity check when the action has no decibel level forms', () => {
        expect(
            admits(
                'set all tracks to 75%',
                [
                    { trackId: vocals.id, gain: 0.75 },
                    { trackId: drums.id, gain: 0.6 },
                ],
                { decibelLevelForms: [] }
            )
        ).toBe(true);
    });

    it('admits distinct values for a merged continuation list whose referenceSlots match the call count', () => {
        expect(
            admits(
                'set the volume to 75% on Vocals, 60% on Drums',
                [
                    { trackId: vocals.id, gain: 0.75 },
                    { trackId: drums.id, gain: 0.6 },
                ],
                { continuationStarts: [33], referenceSlots: 2 }
            )
        ).toBe(true);
    });

    it('refuses distinct values when a merged continuation list does not cover every call', () => {
        expect(
            admits(
                'set the volume to 75% on Vocals, 60% on Drums, 50% on Keys',
                [
                    { trackId: vocals.id, gain: 0.75 },
                    { trackId: drums.id, gain: 0.6 },
                    { trackId: reverb.id, gain: 0.5 },
                ],
                { continuationStarts: [33], referenceSlots: 2 }
            )
        ).toBe(false);
    });

    it('refuses a single-scope setTrackGain expansion that leaves a decibel track clause unanswered', () => {
        expect(
            admits('-3 dB on Drums then set the volume to 75% for Vocals', [{ trackId: vocals.id, gain: 0.75 }], {
                scopeIndex: 1,
            })
        ).toBe(false);
    });

    it('does not refuse non-setTrackGain actions over an unanswered decibel track clause', () => {
        expect(
            admits('-3 dB on Drums then add send to Reverb on Vocals', [{ trackId: vocals.id, busId: reverb.id }], {
                actionName: 'addSend',
                scopeIndex: 1,
                targetRules: [{ argument: 'trackId' }, { argument: 'busId' }],
            })
        ).toBe(true);
    });
});
