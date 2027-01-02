import { describe, expect, it } from 'vitest';

import { resolveMuteHonoringTrackIds } from '../resolveMuteHonoringTrackIds';

describe('resolveMuteHonoringTrackIds', () => {
    it('honors mute on post-fader sidechain key sources and ignores mute on pre-fader sources', () => {
        const result = resolveMuteHonoringTrackIds([
            {
                sourceTrackId: 'kick-pre',
                targetTrackId: 'bass',
                targetDevice: {
                    id: 'comp-pre',
                    name: 'Sidechain',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
                tap: 'pre-fader',
            },
            {
                sourceTrackId: 'snare-post',
                targetTrackId: 'bass',
                targetDevice: {
                    id: 'comp-post',
                    name: 'Sidechain',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
                tap: 'post-fader',
            },
        ]);

        expect(result).toEqual(new Set(['snare-post']));
    });
});
