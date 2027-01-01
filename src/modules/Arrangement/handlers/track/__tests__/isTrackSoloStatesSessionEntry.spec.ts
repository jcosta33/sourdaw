import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { isClearSolosSessionEntry, isRestoreTrackSoloStatesPayload } from '../isTrackSoloStatesSessionEntry';

function validRestorePayload() {
    return {
        expected: [
            { trackId: 'drums', soloed: false },
            { trackId: 'bass', soloed: false },
        ],
        replacement: [
            { trackId: 'drums', soloed: true },
            { trackId: 'bass', soloed: true },
        ],
    };
}

function validClearSolosEntry(): HandlerSessionActionEntry {
    const inverse = validRestorePayload();
    return {
        action: { type: 'clearSolos' },
        inverseAction: { type: 'restoreTrackSoloStates', payload: inverse },
        redoAction: {
            type: 'restoreTrackSoloStates',
            payload: { expected: inverse.replacement, replacement: inverse.expected },
        },
    };
}

describe('isRestoreTrackSoloStatesPayload', () => {
    it('accepts exact mirrored solo-state flips for unique non-empty tracks', () => {
        expect(isRestoreTrackSoloStatesPayload(validRestorePayload())).toBe(true);
    });

    it('rejects empty, sparse, duplicate, mismatched, extra-key, or non-flipping payloads', () => {
        expect(isRestoreTrackSoloStatesPayload(null)).toBe(false);
        expect(isRestoreTrackSoloStatesPayload({ expected: [], replacement: [] })).toBe(false);
        expect(isRestoreTrackSoloStatesPayload({ ...validRestorePayload(), extra: true })).toBe(false);

        const sparse: unknown[] = [];
        sparse.length = 1;
        expect(isRestoreTrackSoloStatesPayload({ expected: sparse, replacement: sparse })).toBe(false);

        expect(
            isRestoreTrackSoloStatesPayload({
                expected: [
                    { trackId: 'drums', soloed: false },
                    { trackId: 'drums', soloed: false },
                ],
                replacement: [
                    { trackId: 'drums', soloed: true },
                    { trackId: 'drums', soloed: true },
                ],
            })
        ).toBe(false);

        expect(
            isRestoreTrackSoloStatesPayload({
                expected: [{ trackId: 'drums', soloed: false }],
                replacement: [{ trackId: 'bass', soloed: true }],
            })
        ).toBe(false);

        expect(
            isRestoreTrackSoloStatesPayload({
                expected: [{ trackId: 'drums', soloed: false }],
                replacement: [{ trackId: 'drums', soloed: false }],
            })
        ).toBe(false);

        expect(
            isRestoreTrackSoloStatesPayload({
                expected: [{ trackId: '', soloed: false }],
                replacement: [{ trackId: '', soloed: true }],
            })
        ).toBe(false);

        expect(
            isRestoreTrackSoloStatesPayload({
                expected: [{ trackId: 'drums', soloed: false, extra: 1 }],
                replacement: [{ trackId: 'drums', soloed: true }],
            })
        ).toBe(false);
    });
});

describe('isClearSolosSessionEntry', () => {
    it('accepts a valid clearSolos entry with mirrored inverse and redo actions', () => {
        expect(isClearSolosSessionEntry(validClearSolosEntry())).toBe(true);
    });

    it('rejects non-undefined action payloads, wrong direction, order mismatch, or broken inversion', () => {
        const valid = validClearSolosEntry();
        expect(
            isClearSolosSessionEntry({
                ...valid,
                action: { type: 'clearSolos', payload: {} } as unknown as HandlerSessionActionEntry['action'],
            })
        ).toBe(false);

        expect(
            isClearSolosSessionEntry({
                action: { type: 'clearSolos' },
                inverseAction: valid.redoAction ?? null,
                redoAction: valid.inverseAction ?? undefined,
            })
        ).toBe(false);

        expect(
            isClearSolosSessionEntry({
                action: { type: 'clearSolos' },
                inverseAction: {
                    type: 'restoreTrackSoloStates',
                    payload: {
                        expected: [
                            { trackId: 'drums', soloed: false },
                            { trackId: 'bass', soloed: false },
                        ],
                        replacement: [
                            { trackId: 'bass', soloed: true },
                            { trackId: 'drums', soloed: true },
                        ],
                    },
                },
                redoAction: {
                    type: 'restoreTrackSoloStates',
                    payload: {
                        expected: [
                            { trackId: 'bass', soloed: true },
                            { trackId: 'drums', soloed: true },
                        ],
                        replacement: [
                            { trackId: 'drums', soloed: false },
                            { trackId: 'bass', soloed: false },
                        ],
                    },
                },
            })
        ).toBe(false);

        expect(
            isClearSolosSessionEntry({
                ...valid,
                redoAction: { type: 'clearSolos' },
            })
        ).toBe(false);
    });
});
