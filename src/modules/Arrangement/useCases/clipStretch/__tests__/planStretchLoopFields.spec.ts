import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { planStretchLoopFields } from '../planStretchLoopFields';

describe('planStretchLoopFields', () => {
    it('changes nothing when the clip keeps its length', () => {
        // Scaling an anchor about this start by one does not give the anchor back bit for bit.
        const clip = ClipDummy.create({
            type: 'audio',
            startBeat: 0.7,
            endBeat: 4.7,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.1,
            audioLoopPassOriginBeat: 0.1,
            audioOffsetSeconds: 0,
            stretchMode: 'repitch',
        });

        expect(clip.startBeat + (0.1 - clip.startBeat)).not.toBe(0.1);
        expect(planStretchLoopFields(clip, { endBeat: clip.endBeat, stretchMode: 'repitch' })).toEqual({});
    });
});
