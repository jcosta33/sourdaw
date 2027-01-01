/**
 * Resetting action replay authority empties the inverse-action map. Called
 * while the project it describes is still open, that leaves the user's undo
 * entries rendering and silently doing nothing; this pins that cost against
 * the real capability store.
 */

import { describe, expect, it } from 'vitest';

import { hasActionReplayCapability, registerActionReplayCapability } from '../../stores/actionReplayCapabilities';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';

describe('resetActionReplayAuthority', () => {
    it('makes a registered entry unreplayable', () => {
        registerActionReplayCapability({
            entryId: 'entry-under-test',
            inverseAction: { type: 'togglePlayback' },
            metadata: {
                id: 'entry-under-test',
                label: 'Toggle playback',
                actionKind: 'togglePlayback',
                source: 'manual',
                timestamp: 1_700_000_000_000,
            },
        });
        expect(hasActionReplayCapability('entry-under-test')).toBe(true);

        resetActionReplayAuthority();

        // This is the cost of calling it: the entry is still in the user's undo
        // list, and it can no longer be replayed.
        expect(hasActionReplayCapability('entry-under-test')).toBe(false);
    });
});
