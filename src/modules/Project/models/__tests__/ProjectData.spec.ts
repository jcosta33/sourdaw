import { describe, it, expect } from 'vitest';

import {
    CURRENT_PROJECT_VERSION,
    MIN_SUPPORTED_PROJECT_VERSION,
    checkProjectDataVersion,
    classifyProjectVersion,
    isSupportedProjectVersion,
} from '../ProjectData';

describe('project version constants', () => {
    it('keeps the supported floor at or below the current version', () => {
        expect(MIN_SUPPORTED_PROJECT_VERSION).toBeLessThanOrEqual(CURRENT_PROJECT_VERSION);
    });
});

describe('classifyProjectVersion', () => {
    it('classifies supported integer versions between floor and current as supported', () => {
        expect(classifyProjectVersion(MIN_SUPPORTED_PROJECT_VERSION)).toEqual({
            status: 'supported',
            version: MIN_SUPPORTED_PROJECT_VERSION,
        });
        expect(classifyProjectVersion(CURRENT_PROJECT_VERSION)).toEqual({
            status: 'supported',
            version: CURRENT_PROJECT_VERSION,
        });
    });

    it('classifies versions above CURRENT_PROJECT_VERSION as too-new', () => {
        expect(classifyProjectVersion(CURRENT_PROJECT_VERSION + 1)).toEqual({
            status: 'too-new',
            version: CURRENT_PROJECT_VERSION + 1,
        });
    });

    it('classifies out-of-range, non-integer, and non-number versions as invalid', () => {
        for (const bad of [0, -1, 1.5, '4', NaN, Infinity, null, undefined]) {
            expect(classifyProjectVersion(bad)).toEqual({ status: 'invalid' });
        }
    });
});

describe('checkProjectDataVersion', () => {
    it('classifies a future-version payload as too-new even when all other fields are absent or changed', () => {
        expect(checkProjectDataVersion({ version: CURRENT_PROJECT_VERSION + 1 })).toEqual({
            status: 'too-new',
            version: CURRENT_PROJECT_VERSION + 1,
        });
        expect(checkProjectDataVersion({ version: CURRENT_PROJECT_VERSION + 5, futureSchema: {} })).toEqual({
            status: 'too-new',
            version: CURRENT_PROJECT_VERSION + 5,
        });
    });

    it('classifies supported payloads as supported and malformed payloads as invalid', () => {
        expect(checkProjectDataVersion({ version: CURRENT_PROJECT_VERSION })).toEqual({
            status: 'supported',
            version: CURRENT_PROJECT_VERSION,
        });
        for (const bad of [null, undefined, 'string', 42, [], {}, { version: 0 }, { version: '4' }]) {
            expect(checkProjectDataVersion(bad)).toEqual({ status: 'invalid' });
        }
    });
});

describe('isSupportedProjectVersion', () => {
    it('accepts the current version', () => {
        expect(isSupportedProjectVersion(CURRENT_PROJECT_VERSION)).toBe(true);
    });

    it('accepts the minimum supported version', () => {
        expect(isSupportedProjectVersion(MIN_SUPPORTED_PROJECT_VERSION)).toBe(true);
    });

    it('rejects a version below the supported floor', () => {
        expect(isSupportedProjectVersion(MIN_SUPPORTED_PROJECT_VERSION - 1)).toBe(false);
    });

    it('rejects a version above the current version', () => {
        expect(isSupportedProjectVersion(CURRENT_PROJECT_VERSION + 1)).toBe(false);
    });

    it('rejects non-integer and non-number versions', () => {
        expect(isSupportedProjectVersion(1.5)).toBe(false);
        expect(isSupportedProjectVersion('1')).toBe(false);
        expect(isSupportedProjectVersion(undefined)).toBe(false);
        expect(isSupportedProjectVersion(null)).toBe(false);
        expect(isSupportedProjectVersion(NaN)).toBe(false);
    });
});
