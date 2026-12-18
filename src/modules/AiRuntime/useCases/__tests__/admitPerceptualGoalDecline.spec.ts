import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type CommandBatchDecline } from '../../models/CommandBatchDecline';
import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { admitPerceptualGoalDecline } from '../admitPerceptualGoalDecline';

registerDeviceEnginePorts();

function track(id: string, name: string): ProjectContextTrack {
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
    tracks: [track('track-bass', 'Bass'), track('track-keys', 'Keys')],
    markers: [],
    sections: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
    vcaGroups: [],
};

const decline: CommandBatchDecline = { kind: 'clarify', reason: 'Which warmth?', questions: ['How warm?'] };

describe('admitPerceptualGoalDecline', () => {
    it('refuses to let a clarification stand for a perceptual goal the catalog answers', () => {
        const admission = admitPerceptualGoalDecline({
            decline,
            prompt: 'make the Bass warmer but keep Keys unchanged',
            context,
            unresolvedExplicitReferences: [],
        });

        expect(admission.status).toBe('refused');
    });

    // The held-state word cannot be read as a protection, so the request is the protection backstop's to refuse
    // and the clarification stands rather than being turned into a plan that may ignore the protection.
    it('admits the clarification when a held word the reader could not read stands in the request', () => {
        const admission = admitPerceptualGoalDecline({
            decline,
            prompt: 'make the Bass warmer but keep the Overall Level locked',
            context,
            unresolvedExplicitReferences: [],
        });

        expect(admission).toEqual({ status: 'admitted' });
    });
});
