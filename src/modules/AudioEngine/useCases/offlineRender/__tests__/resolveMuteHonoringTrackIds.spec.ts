import { describe, expect, it } from 'vitest';

import { resolveMuteHonoringTrackIds } from '../resolveMuteHonoringTrackIds';

describe('resolveMuteHonoringTrackIds', () => {
    it('honors mute on post-fader sidechain key sources and ignores mute on pre-fader sources', () => {
        const result = resolveMuteHonoringTrackIds([
            {
                sourceTrackId: 'kick-pre',
                targetTrackId: 'bass',
                targetDeviceId: 'comp-pre',
                tap: 'pre-fader',
            },
            {
                sourceTrackId: 'snare-post',
                targetTrackId: 'bass',
                targetDeviceId: 'comp-post',
                tap: 'post-fader',
            },
        ]);

        expect(result).toEqual(new Set(['snare-post']));
    });
});
