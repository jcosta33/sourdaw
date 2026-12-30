import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { change, ImmutableString, init, load, save } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

import { decodeSdawFile } from '../decodeSdawFile';
import { encodeSdawFile } from '../encodeSdawFile';

import type { DocumentBundle } from '../../../models/CrdtDocumentTypes';

/**
 * Golden-fixture conformance between the two independent `.sdaw` codecs:
 * `encodeSdawFile` / `decodeSdawFile` here, and the Rust `encode_sdaw` /
 * `decode_sdaw`. Each codec decodes bytes the *other* produced, so neither can
 * drift without the other going red.
 *
 * The shared fixture manifest owns the canonical bundles and which codec writes
 * each fixture.
 */

/**
 * Anchored on `process.cwd()`.
 *
 * That is safe here rather than merely conventional: this repo's vitest cannot be
 * invoked from a subdirectory at all — the runner resolves its package manifest
 * against the working directory and exits with `ENOENT` before collecting any
 * test — so `process.cwd()` is always the repo root when this file runs.
 * Resolving from `import.meta.url` instead is *not* an available alternative:
 * under the Vite transform it is not a `file:` URL, and `fileURLToPath` throws
 * on it.
 */
const FIXTURE_DIR = 'tests/fixtures/sdaw';

function fixturePath(name: string): string {
    return resolve(process.cwd(), FIXTURE_DIR, name);
}

function readFixture(name: string): Uint8Array {
    return new Uint8Array(readFileSync(fixturePath(name)));
}

type FixtureCodec = 'rust' | 'typescript';

type CanonicalAutomerge = {
    actors: Record<FixtureCodec, string>;
    fields: [string, string][];
};

type CanonicalDocument = {
    id: string;
    bytes?: number[];
    automerge?: CanonicalAutomerge;
};

type CanonicalBundle = {
    name: string;
    documents: CanonicalDocument[];
};

type FixtureEntry = {
    name: string;
    bundle: string;
    writtenBy: FixtureCodec;
};

type FixtureManifest = {
    bundles: CanonicalBundle[];
    fixtures: FixtureEntry[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFixtureCodec(value: unknown): value is FixtureCodec {
    return value === 'rust' || value === 'typescript';
}

function isByte(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

function isStringTuple(value: unknown): value is [string, string] {
    return Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === 'string');
}

function isCanonicalAutomerge(value: unknown): value is CanonicalAutomerge {
    if (!isRecord(value)) {
        return false;
    }
    const { actors, fields } = value;
    return (
        isRecord(actors) &&
        typeof actors.rust === 'string' &&
        typeof actors.typescript === 'string' &&
        Array.isArray(fields) &&
        fields.every(isStringTuple)
    );
}

function isCanonicalDocument(value: unknown): value is CanonicalDocument {
    if (!isRecord(value)) {
        return false;
    }
    if (typeof value.id !== 'string') {
        return false;
    }
    if (value.bytes !== undefined && !(Array.isArray(value.bytes) && value.bytes.every(isByte))) {
        return false;
    }
    if (value.automerge !== undefined && !isCanonicalAutomerge(value.automerge)) {
        return false;
    }
    return true;
}

function isCanonicalBundle(value: unknown): value is CanonicalBundle {
    return (
        isRecord(value) &&
        typeof value.name === 'string' &&
        Array.isArray(value.documents) &&
        value.documents.every(isCanonicalDocument)
    );
}

function isFixtureEntry(value: unknown): value is FixtureEntry {
    return (
        isRecord(value) &&
        typeof value.name === 'string' &&
        typeof value.bundle === 'string' &&
        isFixtureCodec(value.writtenBy)
    );
}

function isFixtureManifest(value: unknown): value is FixtureManifest {
    return (
        isRecord(value) &&
        Array.isArray(value.bundles) &&
        value.bundles.every(isCanonicalBundle) &&
        Array.isArray(value.fixtures) &&
        value.fixtures.every(isFixtureEntry)
    );
}

function readFixtureManifest(): FixtureManifest {
    const parsed: unknown = JSON.parse(readFileSync(fixturePath('manifest.json'), 'utf8'));
    if (!isFixtureManifest(parsed)) {
        throw new TypeError(`Invalid .sdaw fixture manifest: ${fixturePath('manifest.json')}`);
    }
    return parsed;
}

/**
 * Build an Automerge document reproducibly.
 *
 * The actor id and the commit timestamp are both pinned. Left to their defaults
 * they are a random actor and `Date.now()`, which makes every regenerated fixture a
 * different file and leaves a reviewer unable to verify a checked-in artifact by
 * regenerating it.
 */
function automergeDoc(actor: string, fields: readonly (readonly [string, string])[]): Uint8Array {
    const doc = change(init<Record<string, string>>(actor), { time: 0 }, (draft) => {
        for (const [key, value] of fields) {
            draft[key] = value;
        }
    });
    return save(doc);
}

function canonicalBundle(name: string, writtenBy: FixtureCodec): DocumentBundle {
    const bundle = readFixtureManifest().bundles.find((candidate) => candidate.name === name);
    if (bundle === undefined) {
        throw new Error(`fixture manifest has no canonical bundle "${name}"`);
    }

    const documents: DocumentBundle = new Map();
    for (const document of bundle.documents) {
        if (document.automerge) {
            documents.set(document.id, automergeDoc(document.automerge.actors[writtenBy], document.automerge.fields));
        } else {
            documents.set(document.id, Uint8Array.from(document.bytes ?? []));
        }
    }
    return documents;
}

function canonicalEmpty(): DocumentBundle {
    return canonicalBundle('empty', 'typescript');
}

function canonicalSingle(): DocumentBundle {
    return canonicalBundle('single', 'typescript');
}

/**
 * Read a root-level string out of a loaded document, narrowing on shape rather
 * than coercing.
 *
 * A string this binding authored reads back as a primitive. One the Rust binding
 * authored (a `Str` scalar) reads back as an `ImmutableString` — `typeof` is
 * `'object'`, and `value === 'alpha'` is **false**. A cross-language reader has to
 * accept both, so this narrows explicitly. It deliberately does not call
 * `String(value)`: that would also swallow a number, or turn a missing key into
 * `'undefined'`, neutralising the very divergence being documented.
 *
 * That asymmetry lives in Automerge's bindings, not in the `.sdaw` container these
 * tests conform — but it does reach production.
 */
function readString(doc: Record<string, unknown>, key: string): string {
    const value = doc[key];
    if (typeof value === 'string') {
        return value;
    }
    if (value instanceof ImmutableString) {
        return value.val;
    }
    throw new Error(`expected "${key}" to be a string or ImmutableString, got ${typeof value}`);
}

function payloadOf(bundle: DocumentBundle, docId: string): Uint8Array {
    const payload = bundle.get(docId);
    if (payload === undefined) {
        throw new Error(`fixture is missing document "${docId}"`);
    }
    return payload;
}

describe('.sdaw conformance: fixtures written by the Rust codec, decoded by TypeScript', () => {
    it('decodes the Rust-written empty bundle to zero documents', () => {
        expect(decodeSdawFile(readFixture('rust-written-empty.sdaw')).size).toBe(0);
    });

    it('encodes an empty bundle to the exact bytes Rust wrote', () => {
        expect(encodeSdawFile(canonicalEmpty())).toEqual(readFixture('rust-written-empty.sdaw'));
    });

    it('decodes the Rust-written single-document bundle to the canonical payload', () => {
        const decoded = decodeSdawFile(readFixture('rust-written-single.sdaw'));
        expect([...decoded.keys()]).toEqual(['root']);
        expect(payloadOf(decoded, 'root')).toEqual(Uint8Array.from([1, 2, 3, 4]));
    });

    it('encodes the single-document bundle to the exact bytes Rust wrote', () => {
        expect(encodeSdawFile(canonicalSingle())).toEqual(readFixture('rust-written-single.sdaw'));
    });

    it('decodes every document of the Rust-written multi-document bundle', () => {
        const decoded = decodeSdawFile(readFixture('rust-written-multi.sdaw'));
        expect([...decoded.keys()]).toEqual(['root', 'track_bass', 'track_kick', 'track_snare']);
        expect(payloadOf(decoded, 'root')).toEqual(Uint8Array.from([1, 2, 3, 4]));
        expect(payloadOf(decoded, 'track_kick')).toEqual(Uint8Array.from([5, 6]));
        expect(payloadOf(decoded, 'track_snare')).toEqual(Uint8Array.from([7, 8, 9]));
        expect(payloadOf(decoded, 'track_bass')).toEqual(Uint8Array.from([10]));
    });

    it('re-encodes the Rust-written multi-document bundle to byte-identical output', () => {
        // This is the byte-for-byte multi-document check, and it lives here because
        // only this side can carry it: given Rust's record order, this encoder
        // reproduces Rust's file exactly. `encode_sdaw` cannot mirror it — it iterates
        // a `HashMap`, so its record order is a per-process random permutation. The
        // Rust side asserts the order-independent equivalent (the multiset of raw
        // record bytes).
        const bytes = readFixture('rust-written-multi.sdaw');
        expect(encodeSdawFile(decodeSdawFile(bytes))).toEqual(bytes);
    });

    it('orders the Rust-written multi-document fixture differently from the TypeScript one', () => {
        // Guards the non-circularity of this whole suite. The Rust generator sorts
        // raw record bytes; this encoder emits Map insertion order. If these two ever
        // became the same bytes, every assertion above could be satisfied by a
        // fixture this language produced itself.
        const rustBytes = readFixture('rust-written-multi.sdaw');
        const tsBytes = readFixture('ts-written-multi.sdaw');
        const rustKeys = [...decodeSdawFile(rustBytes).keys()];
        const tsKeys = [...decodeSdawFile(tsBytes).keys()];

        expect(rustKeys).toEqual(['root', 'track_bass', 'track_kick', 'track_snare']);
        expect(tsKeys).toEqual(['root', 'track_kick', 'track_snare', 'track_bass']);
        expect(rustBytes).not.toEqual(tsBytes);
        expect(rustBytes.length).toBe(tsBytes.length);
    });

    it('loads the Automerge documents Rust wrote and reads their fields', () => {
        const decoded = decodeSdawFile(readFixture('rust-written-automerge.sdaw'));
        const root = load<Record<string, unknown>>(payloadOf(decoded, 'root'));
        expect(readString(root, 'name')).toBe('conformance');
        expect(readString(root, 'kind')).toBe('root');
        const track = load<Record<string, unknown>>(payloadOf(decoded, 'track_a'));
        expect(readString(track, 'label')).toBe('alpha');
    });

    it('reads a Rust-authored string back as an ImmutableString, not a primitive', () => {
        // Pins the divergence `readString` normalises, so it cannot be silently
        // "fixed" by a coercion. A Rust `Str` scalar is not `===` its own text on this
        // side; the divergence reaches production.
        const decoded = decodeSdawFile(readFixture('rust-written-automerge.sdaw'));
        const track = load<Record<string, unknown>>(payloadOf(decoded, 'track_a'));

        expect(track.label).toBeInstanceOf(ImmutableString);
        expect(typeof track.label).toBe('object');
        expect(track.label === 'alpha').toBe(false);
    });

    it('refuses to read a field that is not a string rather than coercing it', () => {
        // Guards `readString` itself. A `String(...)` coercion would silently turn a
        // missing key into `'undefined'` and a number into its digits, which would
        // make every assertion above weaker than it looks.
        const decoded = decodeSdawFile(readFixture('rust-written-automerge.sdaw'));
        const track = load<Record<string, unknown>>(payloadOf(decoded, 'track_a'));

        expect(() => readString(track, 'nope')).toThrow('expected "nope" to be a string or ImmutableString');
    });

    it('rejects a DocId that is not valid UTF-8, as the Rust decoder does', () => {
        expect(() => decodeSdawFile(readFixture('corrupt-invalid-utf8-docid.sdaw'))).toThrow(
            'Invalid UTF-8 in document 0 DocId'
        );
    });
});

describe('.sdaw conformance: TypeScript-authored fixtures', () => {
    it('encodes every TypeScript-authored fixture to its manifest bytes', () => {
        for (const fixture of readFixtureManifest().fixtures) {
            if (fixture.writtenBy !== 'typescript') {
                continue;
            }
            expect(encodeSdawFile(canonicalBundle(fixture.bundle, fixture.writtenBy))).toEqual(
                readFixture(fixture.name)
            );
        }
    });
});

/**
 * Regenerates the TypeScript-authored half of the fixture set. Skipped by default;
 * run it after deliberately changing this encoder, then re-run the Rust conformance
 * tests — they are what proves the change is still readable from the other side:
 *
 *   Set `SDAW_WRITE_FIXTURES=1` to regenerate the TypeScript-authored fixtures.
 */
describe('.sdaw conformance: TypeScript-authored fixture generation', () => {
    it.runIf(process.env.SDAW_WRITE_FIXTURES === '1')('writes the TypeScript-authored fixtures', () => {
        for (const fixture of readFixtureManifest().fixtures) {
            if (fixture.writtenBy !== 'typescript') {
                continue;
            }
            writeFileSync(
                fixturePath(fixture.name),
                encodeSdawFile(canonicalBundle(fixture.bundle, fixture.writtenBy))
            );
        }

        expect(decodeSdawFile(readFixture('ts-written-multi.sdaw')).size).toBe(4);
    });
});
