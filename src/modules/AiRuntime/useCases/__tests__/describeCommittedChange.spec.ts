import { describe, expect, it } from 'vitest';

import { describeAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { describeCommittedChange } from '../describeCommittedChange';

const removeClip: AppAction = { type: 'removeClip', payload: { clipId: 'clip-7f3a' } };

const renderChorus: AppAction = {
    type: 'renderProjectSections',
    payload: {
        sectionIds: ['section-4c1d'],
        jobs: [
            {
                jobId: 'job-9e2b',
                sectionId: 'section-4c1d',
                sectionName: 'Chorus',
                startBeat: 16,
                endBeat: 32,
                sampleRate: 48000,
                tailSeconds: 2,
            },
        ],
    },
};

function historyEntry(label: string, action: AppAction) {
    return {
        id: 'entry-1',
        label,
        timestamp: 0,
        source: 'prompt' as const,
        kind: 'action' as const,
        action,
        inverseAction: null,
    };
}

describe('describeCommittedChange', () => {
    it('drops an id the label carries in brackets', () => {
        const entry = historyEntry('Remove clip "Hook" (clip-7f3a)', removeClip);

        expect(describeCommittedChange(entry, [])).toEqual({
            name: null,
            detail: 'Remove clip "Hook"',
            statesValue: false,
        });
    });

    it.each([
        ['an array of ids', 'Render Chorus (section-4c1d)'],
        ['an object nested in an array', 'Render Chorus (job-9e2b)'],
    ])('drops an id the payload holds in %s', (_place, label) => {
        expect(describeCommittedChange(historyEntry(label, renderChorus), []).detail).toBe('Render Chorus');
    });

    it('describes the action when the id is part of the label itself', () => {
        const entry = historyEntry('Remove clip clip-7f3a', removeClip);

        const { detail } = describeCommittedChange(entry, []);

        expect(detail).toBe(describeAction(removeClip));
        expect(detail).not.toContain('clip-7f3a');
    });

    it('keeps the history label for a track the project no longer holds', () => {
        const entry = historyEntry('Mute the vocal', {
            type: 'muteTrack',
            payload: { trackId: 'track-gone', muted: true, expectedMuted: false },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-keys', name: 'Keys' }])).toEqual({
            name: null,
            detail: 'Mute the vocal',
            statesValue: false,
        });
    });

    it.each([
        ['Sub', 'Rename track to "Sub"'],
        ['Keys (L)', 'Rename track to "Keys (L)"'],
    ])('does not repeat the name %s before a label that already names it', (name, label) => {
        const entry = historyEntry(label, { type: 'renameTrack', payload: { trackId: 'track-bass', name } });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name }])).toEqual({
            name: null,
            detail: label,
            statesValue: false,
        });
    });

    it('names the track before a label that only holds its name inside a longer word', () => {
        const entry = historyEntry('Add Bassline', {
            type: 'renameTrack',
            payload: { trackId: 'track-bass', name: 'x' },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name: 'Bass' }])).toEqual({
            name: 'Bass',
            detail: 'Add Bassline',
            statesValue: false,
        });
    });

    it('states the value of a mixer change after the track name, whatever its label says', () => {
        const entry = historyEntry('Mute Bass', {
            type: 'muteTrack',
            payload: { trackId: 'track-bass', muted: true, expectedMuted: false },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-bass', name: 'Bass' }])).toEqual({
            name: 'Bass',
            detail: 'Muted',
            statesValue: true,
        });
    });
});
