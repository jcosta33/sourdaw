import { describe, expect, it } from 'vitest';

import { folderContext, foreignCall, projectContext } from '../../../__tests__/trackRoutingDeviceFixture';
import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeTrackToolCall, trackActionNames, trackStrategyRegistry } from '../trackStrategy';

describe('trackStrategy', () => {
    it('registers exactly the exported track action names', () => {
        expect(new Set(trackStrategyRegistry.keys())).toEqual(new Set(trackActionNames));
    });

    it('returns null for a name owned by another family', () => {
        expect(bridgeTrackToolCall({ call: foreignCall, context: projectContext, index: 0 })).toBeNull();
    });

    it('reproduces the addTrack rejection reason for an unsupported kind', () => {
        expect(
            bridgeTrackToolCall({
                call: { name: 'addTrack', arguments: { name: 'New Bus', kind: 'bus' } },
                context: projectContext,
                index: 2,
            })
        ).toEqual({
            index: 2,
            name: 'addTrack',
            reason: 'Expected an optional safe name and one of audio, midi, folder, or vca',
        });
    });

    it('leaves a nameless track for the owner to name and still refuses an unsafe or non-string name', () => {
        expect(
            bridgeTrackToolCall({
                call: { name: 'addTrack', arguments: { kind: 'midi' } },
                context: projectContext,
                index: 0,
            })
        ).toEqual({ type: 'addTrack', payload: { kind: 'midi', select: false } });
        for (const name of [42, '', '<b>Lead</b>']) {
            expect(
                bridgeTrackToolCall({
                    call: { name: 'addTrack', arguments: { name, kind: 'midi' } },
                    context: projectContext,
                    index: 1,
                })
            ).toEqual({
                index: 1,
                name: 'addTrack',
                reason: 'Expected an optional safe name and one of audio, midi, folder, or vca',
            });
        }
    });

    describe('display edits', () => {
        const bridge = (name: string, args: Record<string, unknown>, context = folderContext) =>
            bridgeTrackToolCall({ call: { name, arguments: args }, context, index: 0 });

        it('bridges fold and height to their payloads', () => {
            expect(bridge('foldTrack', { trackId: 'track-drums-folder', folded: true })).toEqual({
                type: 'foldTrack',
                payload: { trackId: 'track-drums-folder', folded: true },
            });
            expect(bridge('setTrackHeight', { trackId: 'track-vox', height: 120 })).toEqual({
                type: 'setTrackHeight',
                payload: { trackId: 'track-vox', height: 120 },
            });
        });

        it('bridges hide and show to their payloads', () => {
            expect(bridge('hideTrack', { trackId: 'track-vox', hidden: true })).toEqual({
                type: 'hideTrack',
                payload: { trackId: 'track-vox', hidden: true },
            });
            expect(bridge('hideTrack', { trackId: 'track-drums-folder', hidden: false })).toEqual({
                type: 'hideTrack',
                payload: { trackId: 'track-drums-folder', hidden: false },
            });
        });

        const masterContext: ProjectContext = {
            ...folderContext,
            tracks: [...folderContext.tracks, { ...folderContext.tracks[0]!, id: 'master', kind: 'master' }],
        };

        it('bridges disable and enable to their payloads', () => {
            expect(bridge('disableTrack', { trackId: 'track-vox', disabled: true })).toEqual({
                type: 'disableTrack',
                payload: { trackId: 'track-vox', disabled: true },
            });
            expect(bridge('disableTrack', { trackId: 'track-drums-folder', disabled: false })).toEqual({
                type: 'disableTrack',
                payload: { trackId: 'track-drums-folder', disabled: false },
            });
        });

        it('bridges notes to their payload, including empty notes and notes of exactly the limit', () => {
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: 'Re-record the bridge' })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: 'Re-record the bridge' },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: '' })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: '' },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: 'x'.repeat(2000) })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: 'x'.repeat(2000) },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: '🎵'.repeat(1500) })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: '🎵'.repeat(1500) },
            });
            expect(bridge('setTrackNotes', { trackId: 'track-vox', notes: '🎵'.repeat(2000) })).toEqual({
                type: 'setTrackNotes',
                payload: { trackId: 'track-vox', notes: '🎵'.repeat(2000) },
            });
        });

        it('rejects disabling the master track', () => {
            expect(bridge('disableTrack', { trackId: 'master', disabled: true }, masterContext)).toEqual({
                index: 0,
                name: 'disableTrack',
                reason: 'Expected an available non-master trackId and boolean disabled value',
            });
        });

        const FOLD_REASON = 'Expected an available folder trackId and boolean folded value';
        const HIDE_REASON = 'Expected an available trackId and boolean hidden value';
        const HEIGHT_REASON = 'Expected an available trackId and a height from 30 through 300';
        const DISABLE_REASON = 'Expected an available non-master trackId and boolean disabled value';
        const NOTES_REASON = 'Expected an available trackId and notes text of at most 2000 characters';

        it.each([
            ['disableTrack', { trackId: 'ghost', disabled: true }, DISABLE_REASON],
            ['disableTrack', { trackId: 'track-vox', disabled: 'yes' }, DISABLE_REASON],
            ['disableTrack', { trackId: 'track-vox' }, DISABLE_REASON],
            ['setTrackNotes', { trackId: 'ghost', notes: 'x' }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 5 }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox' }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 'x'.repeat(2001) }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: '🎵'.repeat(2001) }, NOTES_REASON],
            ['setTrackNotes', { trackId: 'track-vox', notes: 'x', expectedNotes: 'y' }, NOTES_REASON],
            ['hideTrack', { trackId: 'ghost', hidden: true }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox', hidden: 'yes' }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox' }, HIDE_REASON],
            ['hideTrack', { trackId: 'track-vox', hidden: true, expectedHidden: false }, HIDE_REASON],
            ['foldTrack', { trackId: 'track-vox', folded: true }, FOLD_REASON],
            ['foldTrack', { trackId: 'ghost', folded: true }, FOLD_REASON],
            ['foldTrack', { trackId: 'track-drums-folder', folded: 'yes' }, FOLD_REASON],
            ['foldTrack', { trackId: 'track-drums-folder', folded: true, extra: 1 }, FOLD_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: 29 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: 301 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'ghost', height: 100 }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: Number.NaN }, HEIGHT_REASON],
            ['setTrackHeight', { trackId: 'track-vox', height: '100' }, HEIGHT_REASON],
        ])('rejects %s with %j', (name, args, reason) => {
            expect(bridge(name, args)).toEqual({ index: 0, name, reason });
        });
    });
});
