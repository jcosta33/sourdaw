import { describe, expect, it } from 'vitest';

import { type ClipStretchStateSnapshot } from '../../../events/arrangementClipAppActions';
import { type StretchLoopFields } from '../planStretchLoopFields';
import { stretchLoopFieldsForRestore } from '../stretchLoopFieldsForRestore';

describe('stretchLoopFieldsForRestore', () => {
    const expected: ClipStretchStateSnapshot = {
        startBeat: 0,
        endBeat: 8,
        mode: { present: true, value: 'repitch' },
        ratio: { present: true, value: 2 },
        loopLength: 4,
        loopOriginBeat: 1,
        audioLoopPassOriginBeat: 2,
    };
    const replacement: ClipStretchStateSnapshot = {
        startBeat: 0,
        endBeat: 4,
        mode: { present: false, value: 'off' },
        ratio: { present: false, value: 1 },
        loopLength: 8,
        loopOriginBeat: 0,
        audioLoopPassOriginBeat: 4,
    };

    it('restores each loop field only while it still holds its recorded post-stretch value', () => {
        const current: StretchLoopFields = {
            loopLength: 1,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 3,
        };

        expect(stretchLoopFieldsForRestore(current, expected, replacement)).toEqual({ loopOriginBeat: 0 });
    });

    it('returns every recorded replacement while all current loop fields match', () => {
        const current: StretchLoopFields = {
            loopLength: 4,
            loopOriginBeat: 1,
            audioLoopPassOriginBeat: 2,
        };

        expect(stretchLoopFieldsForRestore(current, expected, replacement)).toEqual({
            loopLength: 8,
            loopOriginBeat: 0,
            audioLoopPassOriginBeat: 4,
        });
    });
});
