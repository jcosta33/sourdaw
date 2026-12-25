import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { type ProjectContext } from '../../../models/ProjectContext';
import { groundCompiledCommandBatch } from '../../groundCompiledCommandBatch';
import { refinementClauseReader } from '../refinementClauseReader';
import { refinementProtectionForms } from '../refinementProtectionForms';
import { refinementRequestReading } from '../refinementRequestReading';

registerDeviceEnginePorts();

type Track = ProjectContext['tracks'][number];
type Call = { name: string; arguments: Record<string, unknown> };

function track(id: string, name: string, overrides: Partial<Track> = {}): Track {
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
        frozen: false,
        ...overrides,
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
    automationLanes: [],
    tracks: [
        track('track-bass', 'Bass'),
        track('track-keys', 'Keys'),
        track('track-drums', 'Drums', {
            clipCount: 1,
            clips: [{ id: 'clip-snare', name: 'Snare Take', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 }],
        }),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const mute = (trackId: string): Call => ({ name: 'muteTrack', arguments: { trackId, muted: true } });
const lower = (trackId: string): Call => ({ name: 'setTrackGain', arguments: { trackId, deltaDb: -2 } });

function basis(prompt: string, toolCalls: Call[], projectContext: ProjectContext = context) {
    const result = groundCompiledCommandBatch({
        toolCalls,
        context: projectContext,
        prompt,
        projectRevision: undefined,
        workflowCapabilityId: undefined,
        compilerEvidence: undefined,
        selectedCompilations: [],
        transformCommands: [],
        transformTargetIds: [],
        creativeAuthority: undefined,
        providerProposal: null,
    });
    if (result.status !== 'grounded' || result.groundingBasis === undefined) {
        throw new Error(`Expected real grounded basis for ${prompt}: ${result.status}`);
    }
    return result.groundingBasis;
}

function read(text: string, pending: ReturnType<typeof basis>, projectContext: ProjectContext = context) {
    const removals = refinementClauseReader.removals({ text, basis: pending, context: projectContext });
    if (removals.status !== 'read') {
        throw new Error(`Expected removal reading: ${removals.status}`);
    }
    return { text, basis: pending, context: projectContext, ...removals };
}

describe('refinement grammar at its owning readers', () => {
    it('asks when a masked protection names pending and off-card objects', () => {
        const projectContext = {
            ...context,
            tracks: [
                track('track-snare', 'Snare'),
                track('track-bass', 'Bass'),
                track('track-long-name', 'Snare and Bass alone'),
            ],
        };
        const pending = basis('turn Snare down 2 dB', [lower('track-snare')], projectContext);
        const text = 'leave Snare and Bass alone';
        const clauses = refinementRequestReading.clauses(text, projectContext);
        expect(clauses).toHaveLength(1);
        expect(clauses[0]?.masked).toBe(`leave ${'□'.repeat('Snare and Bass alone'.length)}`);
        expect(refinementClauseReader.removals({ text, basis: pending, context: projectContext })).toEqual({
            status: 'clarify',
            reason: 'The refinement keeps something unchanged that it cannot protect apart from the pending changes.',
            question:
                '"leave Snare and Bass alone" keeps something a pending change acts on, or names no one object. Name each object off the proposal to keep, as in "keep the Bass unchanged", or the pending change to remove, as in "remove the snare".',
        });
    });

    it('asks where a pushed pan should land', () => {
        const pending = basis('pan Bass left 30%', [
            { name: 'setTrackPan', arguments: { trackId: 'track-bass', pan: -30 } },
        ]);
        expect(refinementClauseReader.values(read('push it 10 right', pending))).toEqual({
            status: 'clarify',
            reason: 'The refinement leaves part of the change it asks for open.',
            question:
                'Should the pan land at 10 or move 10 toward that side? Say where it should land, as in "pan it 10 right".',
        });
    });

    it('asks for an apostrophe at a word boundary but reads internal apostrophes', () => {
        const text = "turn the mix' level down 2 dB";
        expect(refinementRequestReading.clauses(text, context)[0]?.masked).toContain("mix'");
        const result = refinementClauseReader.unreadMark({ text, context });
        expect(result).toMatchObject({
            reason: 'The refinement holds a mark its clause grammar does not read.',
            question: expect.stringContaining("'"),
        });
        expect(refinementClauseReader.unreadMark({ text: "don't touch Bass", context })).toBeNull();
    });

    it('reads quotes around an actual clip reference', () => {
        const text = 'leave "Snare Take" unchanged';
        const clauses = refinementRequestReading.clauses(text, context);
        expect(clauses).toHaveLength(1);
        expect(clauses[0]?.masked).toBe('leave "clip□□□□□□" unchanged');
        expect(refinementClauseReader.unreadMark({ text, context })).toBeNull();
    });

    it.each(['afresh', 'anew'])('asks whether an addition %s replaces the pending change', (word) => {
        const pending = basis('mute Keys', [mute('track-keys')]);
        const result = refinementClauseReader.combination(read(`mute Bass ${word}`, pending));
        expect(result).toMatchObject({
            status: 'clarify',
            reason: 'The refinement adds a change without saying whether the pending changes stay.',
            question: expect.stringContaining('replaces or restricts'),
        });
        expect(refinementClauseReader.combination(read('mute Bass', pending))).toEqual({ status: 'read' });
    });

    it('uses the source clause matching the pending action type', () => {
        const pending = basis('mute Bass and turn Bass down 2 dB', [mute('track-bass'), lower('track-bass')]);
        expect(pending.commands.map((command) => command.type)).toEqual(['muteTrack', 'setTrackGain']);
        expect(pending.commands.map((command) => command.sourceCallIndex)).toEqual([0, 1]);
        expect(refinementClauseReader.combination(read('turn Bass down', pending))).toEqual({ status: 'read' });
    });

    it('reads an opening conjunction before a changed toggle', () => {
        const pending = basis('mute Bass', [mute('track-bass')]);
        for (const text of ['and unmute Bass', 'unmute Bass']) {
            const result = refinementClauseReader.values(read(text, pending));
            expect(result.status).toBe('bound');
            if (result.status !== 'bound') {
                throw new Error('Expected bound toggle');
            }
            expect([...result.values.entries()]).toEqual([
                [
                    0,
                    expect.objectContaining({
                        argument: 'muted',
                        toggled: false,
                        expected: null,
                        keptPendingDirection: false,
                    }),
                ],
            ]);
        }
    });

    it('keeps an already held toggle as a restatement', () => {
        const pending = basis('mute Bass', [mute('track-bass')]);
        const result = refinementClauseReader.values(read('mute Bass', pending));
        expect(result.status).toBe('bound');
        if (result.status !== 'bound') {
            throw new Error('Expected bound restatement');
        }
        expect([...result.values.entries()]).toEqual([]);
        expect(result.comparative).toBeNull();
    });

    it.each([
        ['Bass locked', ['track-bass']],
        ['with Bass locked', ['track-bass']],
        ['Bass and Keys as they were', ['track-bass', 'track-keys']],
        ['with Bass and Keys as they were', ['track-bass', 'track-keys']],
        ['Bass frozen', ['track-bass']],
        ['Bass fixed', ['track-bass']],
        ['Bass safe', ['track-bass']],
        ['Bass as it was', ['track-bass']],
    ])('reads headless held-state protection "%s" in refinement (#8595)', (text, expectedIds) => {
        const pending = basis('mute Drums', [mute('track-drums')]);
        const result = refinementClauseReader.removals({ text, basis: pending, context });

        expect(result.status).toBe('read');
        if (result.status !== 'read') {
            throw new Error(`Expected read protection, got ${result.status}`);
        }
        expect(result.protectedTargets.map((target) => target.id)).toEqual(expectedIds);
    });

    it.each(['the bass is frozen', 'set bass fixed'])(
        'returns null from refinementProtectionForms.read for non-protection "%s" (#8595)',
        (words) => {
            const candidates = refinementRequestReading.candidates(context);
            expect(refinementProtectionForms.read(words, { candidates, pendingIds: new Set() })).toBeNull();
        }
    );
});
