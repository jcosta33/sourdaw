import { describe, it, expect, vi, beforeEach } from 'vitest';

import { panicGrandBoule } from '../panicGrandBoule';

const mocks = vi.hoisted(() => ({
    engine: {
        allNotesOff: vi.fn(),
    },
}));

describe('GrandBoule Use Cases', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe('panicGrandBoule', () => {
        it('calls allNotesOff on engine', () => {
            panicGrandBoule({ engine: mocks.engine as any });
            expect(mocks.engine.allNotesOff).toHaveBeenCalled();
        });
    });
});
