import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';

import { writeClipLoopLength } from '../writeClipLoopLength';

describe('writeClipLoopLength', () => {
    it.each([0, -2, Number.NaN, Number.POSITIVE_INFINITY])(
        'does not restore an unusable numeric length (%s)',
        (write) => {
            const clip = ClipDummy.create();
            const edited = { ...clip, endBeat: 8 };

            expect(writeClipLoopLength(clip, edited, write)).toBe(edited);
        }
    );
});
