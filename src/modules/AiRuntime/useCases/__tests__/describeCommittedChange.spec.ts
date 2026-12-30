import { describe, expect, it } from 'vitest';

import { describeAction } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { describeCommittedChange } from '../describeCommittedChange';

const removeClip: AppAction = { type: 'removeClip', payload: { clipId: 'clip-7f3a' } };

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

        expect(describeCommittedChange(entry, [])).toBe('Remove clip "Hook"');
    });

    it('describes the action when the id is part of the label itself', () => {
        const entry = historyEntry('Remove clip clip-7f3a', removeClip);

        const description = describeCommittedChange(entry, []);

        expect(description).toBe(describeAction(removeClip));
        expect(description).not.toContain('clip-7f3a');
    });

    it('keeps the history label for a track the project no longer holds', () => {
        const entry = historyEntry('Mute the vocal', {
            type: 'muteTrack',
            payload: { trackId: 'track-gone', muted: true, expectedMuted: false },
        });

        expect(describeCommittedChange(entry, [{ id: 'track-keys', name: 'Keys' }])).toBe('Mute the vocal');
    });
});
