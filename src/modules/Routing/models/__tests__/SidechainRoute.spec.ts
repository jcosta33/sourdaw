import { describe, expect, it } from 'vitest';

import {
    createSidechainRoute,
    DEFAULT_SIDECHAIN_TAP,
    isSidechainTapPoint,
    LEGACY_SIDECHAIN_TAP,
    sidechainRoutesMatch,
} from '../SidechainRoute';

describe('createSidechainRoute', () => {
    it('builds a route with required fields, unique ids, and pre-fader default tap', () => {
        const alpha = createSidechainRoute('src-a', 'tgt-a', 'dev-a');
        const b = createSidechainRoute('src-b', 'tgt-b', 'dev-b', 'ratio', 0.5, 'post-fader');

        expect(alpha.sourceTrackId).toBe('src-a');
        expect(alpha.targetTrackId).toBe('tgt-a');
        expect(alpha.targetDeviceId).toBe('dev-a');
        expect(alpha.targetParameterId).toBe('threshold');
        expect(alpha.gain).toBe(1);
        expect(alpha.tap).toBe(DEFAULT_SIDECHAIN_TAP);
        expect(alpha.tap).toBe('pre-fader');
        expect(alpha.id).toMatch(/^sidechain-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

        expect(b.targetParameterId).toBe('ratio');
        expect(b.gain).toBe(0.5);
        expect(b.tap).toBe('post-fader');
        expect(b.id).not.toBe(alpha.id);
    });

    it('matches tap points in sidechainRoutesMatch and validates tap values', () => {
        const pre = createSidechainRoute('src', 'tgt', 'dev', 'threshold', 1, 'pre-fader');
        const post = { ...pre, tap: LEGACY_SIDECHAIN_TAP };

        expect(sidechainRoutesMatch(pre, structuredClone(pre))).toBe(true);
        expect(sidechainRoutesMatch(pre, post)).toBe(false);
        expect(isSidechainTapPoint('pre-fader')).toBe(true);
        expect(isSidechainTapPoint('post-fader')).toBe(true);
        expect(isSidechainTapPoint('bogus')).toBe(false);
        expect(isSidechainTapPoint(undefined)).toBe(false);
    });
});
