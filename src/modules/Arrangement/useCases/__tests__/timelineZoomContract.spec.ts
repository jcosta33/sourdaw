import { describe, expect, it } from 'vitest';

import * as stores from '../../stores';
import * as useCases from '../index';

describe('timeline zoom public contract', () => {
    it('exposes the owning view operation and keeps the store writer private', () => {
        expect(useCases.zoomTimelineBy).toBeTypeOf('function');
        expect(stores).not.toHaveProperty('zoomTimeline');
    });
});
