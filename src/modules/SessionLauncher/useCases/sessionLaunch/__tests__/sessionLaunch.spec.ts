import { describe, it, expect, beforeEach } from 'vitest';

import { sessionLaunchStore } from '../../../stores/sessionLaunchStore';
import { launchSessionScene } from '../launchSessionScene';
import { stopAllSessionSlots } from '../stopAllSessionSlots';
import { toggleSessionSlot } from '../toggleSessionSlot';

describe('sessionLaunch write boundary', () => {
    beforeEach(() => {
        sessionLaunchStore.set({ activeSlots: {} });
    });

    describe('toggleSessionSlot', () => {
        it('launches the clip id when the track has no active slot', () => {
            toggleSessionSlot('track-1', 'clip-2');
            expect(sessionLaunchStore.value?.activeSlots).toEqual({ 'track-1': 'clip-2' });
        });

        it('clears the slot when the same clip id is already active', () => {
            toggleSessionSlot('track-1', 'clip-2');
            toggleSessionSlot('track-1', 'clip-2');
            expect(sessionLaunchStore.value?.activeSlots).toEqual({});
        });

        it('switches to a different clip id without clearing', () => {
            toggleSessionSlot('track-1', 'clip-2');
            toggleSessionSlot('track-1', 'clip-5');
            expect(sessionLaunchStore.value?.activeSlots).toEqual({ 'track-1': 'clip-5' });
        });

        it('leaves other tracks untouched, including an active hidden track', () => {
            sessionLaunchStore.set({ activeSlots: { 'hidden-track': 'clip-h1' } });
            toggleSessionSlot('track-1', 'clip-2');
            toggleSessionSlot('track-2', 'clip-3');
            expect(sessionLaunchStore.value?.activeSlots).toEqual({
                'hidden-track': 'clip-h1',
                'track-1': 'clip-2',
                'track-2': 'clip-3',
            });
        });
    });

    describe('launchSessionScene', () => {
        const track1 = { id: 'track-1', clips: [{ id: 'clip-1a' }, { id: 'clip-1b' }] };
        const track2 = { id: 'track-2', clips: [{ id: 'clip-2a' }] };
        const track3 = { id: 'track-3', clips: [{ id: 'clip-3a' }, { id: 'clip-3b' }] };

        it('resolves each track clip at sceneIndex and stores its clip id', () => {
            launchSessionScene([track1, track2, track3], 0);
            expect(sessionLaunchStore.value?.activeSlots).toEqual({
                'track-1': 'clip-1a',
                'track-2': 'clip-2a',
                'track-3': 'clip-3a',
            });
        });

        it('omits tracks without a clip at sceneIndex', () => {
            launchSessionScene([track1, track2, track3], 1);
            expect(sessionLaunchStore.value?.activeSlots).toEqual({
                'track-1': 'clip-1b',
                'track-3': 'clip-3b',
            });
        });

        it('replaces targeted track slots while preserving non-targeted tracks', () => {
            sessionLaunchStore.set({
                activeSlots: {
                    'track-1': 'clip-1b',
                    'track-2': 'clip-2a',
                    'hidden-track': 'clip-h1',
                },
            });
            launchSessionScene([track1, { id: 'track-2', clips: [] }], 0);
            expect(sessionLaunchStore.value?.activeSlots).toEqual({
                'track-1': 'clip-1a',
                'hidden-track': 'clip-h1',
            });
        });

        it('sets empty activeSlots when no track has a clip at sceneIndex', () => {
            toggleSessionSlot('track-1', 'clip-1a');
            launchSessionScene([track1, track2], 4);
            expect(sessionLaunchStore.value?.activeSlots).toEqual({});
        });

        it('resolves the clip currently at sceneIndex after earlier clips are removed or reordered', () => {
            const afterDelete = { id: 'track-1', clips: [{ id: 'clip-1b' }] };
            const reordered = { id: 'track-3', clips: [{ id: 'clip-3b' }, { id: 'clip-3a' }] };
            launchSessionScene([afterDelete, reordered], 0);
            expect(sessionLaunchStore.value?.activeSlots).toEqual({
                'track-1': 'clip-1b',
                'track-3': 'clip-3b',
            });
        });
    });

    describe('stopAllSessionSlots', () => {
        it('clears all active slots', () => {
            launchSessionScene(
                [
                    { id: 'track-1', clips: [{ id: 'clip-1a' }] },
                    { id: 'track-2', clips: [{ id: 'clip-2a' }] },
                ],
                0
            );
            stopAllSessionSlots();
            expect(sessionLaunchStore.value?.activeSlots).toEqual({});
        });
    });
});
