import { describe, expect, it } from 'vitest';

import { createTrack } from '../../../models/Track';
import { hasCleanCreatedTrackDefaults } from '../hasCleanCreatedTrackDefaults';

describe('hasCleanCreatedTrackDefaults', () => {
    it.each([
        ['the current default', 40, true],
        ['the earlier default, as recorded in older undo history', 80, true],
        ['another height', 64, false],
    ])('admits a created bus at %s', (_case, height, admitted) => {
        const bus = createTrack({ name: 'Bus', kind: 'bus' });

        expect(hasCleanCreatedTrackDefaults({ ...bus, height }, { soloSafe: bus.soloSafe, checkPanZero: true })).toBe(
            admitted
        );
    });
});
