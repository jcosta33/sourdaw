import { describe, expect, it } from 'vitest';

import { hashBytesSha256 } from '#/infra/archive/contentHash';
import { bytesToBase64 } from '#/utils/base64';

import { readProjectOriginalMediaArchive } from '../readProjectOriginalMediaArchive';

function makeArchive(overrides?: Record<string, unknown>) {
    return {
        originalMedia: {
            format: 'sourdaw-original-media-v1',
            assets: [],
            unavailable: [],
            ...overrides,
        },
    };
}

describe('readProjectOriginalMediaArchive', () => {
    it('returns null when originalMedia is absent or value is not an object', () => {
        expect(readProjectOriginalMediaArchive({ version: 2 })).toBeNull();
        expect(readProjectOriginalMediaArchive({})).toBeNull();
        expect(readProjectOriginalMediaArchive(null)).toBeNull();
        expect(readProjectOriginalMediaArchive(undefined)).toBeNull();
        expect(readProjectOriginalMediaArchive('archive')).toBeNull();
        expect(readProjectOriginalMediaArchive(42)).toBeNull();
    });

    it('decodes valid assets into a Uint8Array map and preserves unavailable hashes in order', () => {
        const firstBytes = new Uint8Array([0, 1, 127, 128, 255]);
        const secondBytes = new Uint8Array([255, 0, 42]);
        const firstHash = hashBytesSha256(firstBytes);
        const secondHash = hashBytesSha256(secondBytes);
        const unavailableFirst = hashBytesSha256(new Uint8Array([3]));
        const unavailableSecond = hashBytesSha256(new Uint8Array([4, 4]));

        const result = readProjectOriginalMediaArchive(
            makeArchive({
                assets: [
                    { hash: secondHash, bytes: bytesToBase64(secondBytes) },
                    { hash: firstHash, bytes: bytesToBase64(firstBytes) },
                ],
                unavailable: [unavailableSecond, unavailableFirst],
            })
        );

        expect(result).not.toBeNull();
        expect(result?.media).toEqual(
            new Map([
                [secondHash, secondBytes],
                [firstHash, firstBytes],
            ])
        );
        expect(result?.media.get(firstHash)).toBeInstanceOf(Uint8Array);
        expect(result?.unavailable).toEqual([unavailableSecond, unavailableFirst]);
    });

    it('returns an empty map and empty unavailable list for empty arrays', () => {
        const result = readProjectOriginalMediaArchive(makeArchive());

        expect(result).not.toBeNull();
        expect(result?.media).toBeInstanceOf(Map);
        expect(result?.media.size).toBe(0);
        expect(result?.unavailable).toEqual([]);
    });

    it.each([
        { value: { ...makeArchive().originalMedia, format: 'sourdaw-original-media-v2' } },
        { value: null },
        { value: 'sourdaw-original-media-v1' },
        { value: { ...makeArchive().originalMedia, assets: 'not-an-array' } },
        { value: { ...makeArchive().originalMedia, unavailable: 'not-an-array' } },
        { value: { format: 'sourdaw-original-media-v1', assets: [] } },
    ])('throws archive-invalid when originalMedia shape or format is wrong: $value', ({ value }) => {
        expect(() => readProjectOriginalMediaArchive({ originalMedia: value })).toThrow(
            'Project original media archive is invalid'
        );
    });

    it('throws invalid-entry when an asset hash is malformed or lacks the sha256 prefix', () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const hash = hashBytesSha256(bytes);

        for (const badHash of [hash.slice('sha256:'.length), 'sha256:1234', hash.toUpperCase()]) {
            expect(() =>
                readProjectOriginalMediaArchive(
                    makeArchive({ assets: [{ hash: badHash, bytes: bytesToBase64(bytes) }] })
                )
            ).toThrow('Project original media archive has an invalid entry');
        }
    });

    it('throws invalid-entry when asset bytes are not a string or asset entry is malformed', () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const hash = hashBytesSha256(bytes);

        for (const badAssets of [[{ hash, bytes: 123 }], [{ hash }], [null], ['asset']]) {
            expect(() => readProjectOriginalMediaArchive(makeArchive({ assets: badAssets }))).toThrow(
                'Project original media archive has an invalid entry'
            );
        }
    });

    it('throws invalid-entry when two asset entries repeat the same hash', () => {
        const bytes = new Uint8Array([5, 6, 7]);
        const hash = hashBytesSha256(bytes);

        expect(() =>
            readProjectOriginalMediaArchive(
                makeArchive({
                    assets: [
                        { hash, bytes: bytesToBase64(bytes) },
                        { hash, bytes: bytesToBase64(bytes) },
                    ],
                })
            )
        ).toThrow('Project original media archive has an invalid entry');
    });

    it('throws when asset bytes are invalid base64 and atob rejects', () => {
        const hash = hashBytesSha256(new Uint8Array([8, 9]));

        expect(() =>
            readProjectOriginalMediaArchive(makeArchive({ assets: [{ hash, bytes: '%%%not-valid-base64%%%' }] }))
        ).toThrow();
    });

    it('throws invalid-unavailable-hash for malformed unavailable hashes', () => {
        for (const badHash of ['sha256:nothex', 'deadbeef', 123, null]) {
            expect(() => readProjectOriginalMediaArchive(makeArchive({ unavailable: [badHash] }))).toThrow(
                'Project original media archive has an invalid unavailable hash'
            );
        }
    });

    it('throws invalid-unavailable-hash when unavailable hashes repeat', () => {
        const hash = hashBytesSha256(new Uint8Array([10, 11]));

        expect(() => readProjectOriginalMediaArchive(makeArchive({ unavailable: [hash, hash] }))).toThrow(
            'Project original media archive has an invalid unavailable hash'
        );
    });

    it('throws invalid-unavailable-hash when an unavailable hash overlaps media', () => {
        const bytes = new Uint8Array([12, 13]);
        const hash = hashBytesSha256(bytes);

        expect(() =>
            readProjectOriginalMediaArchive(
                makeArchive({
                    assets: [{ hash, bytes: bytesToBase64(bytes) }],
                    unavailable: [hash],
                })
            )
        ).toThrow('Project original media archive has an invalid unavailable hash');
    });
});
