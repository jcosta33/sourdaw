import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleAddChordEvent } from '../handleAddChordEvent';

const mocks = vi.hoisted(() => ({
    addChordEvent: vi.fn<typeof import('../../../useCases/chordTrack/addChordEvent').addChordEvent>(),
}));

vi.mock('../../../useCases/chordTrack/addChordEvent', () => ({
    addChordEvent: mocks.addChordEvent,
}));

describe('handleAddChordEvent', () => {
    beforeEach(() => vi.clearAllMocks());

    it('delegates to addChordEvent with sanitized payload', () => {
        void handleAddChordEvent.execute({
            type: 'addChordEvent',
            payload: { beat: 4, root: 0, quality: 'minor', duration: 8, eventId: 'chord-test' },
        });

        expect(mocks.addChordEvent).toHaveBeenCalledWith(4, 0, 'minor', 8, 'chord-test');
    });

    it.each(['garbage', 'constructor'])('falls back to major for invalid quality %j', (quality) => {
        void handleAddChordEvent.execute({
            type: 'addChordEvent',
            payload: { beat: 0, root: 2, quality, eventId: 'chord-test' },
        });

        expect(mocks.addChordEvent).toHaveBeenCalledWith(0, 2, 'major', 4, 'chord-test');
    });
});
