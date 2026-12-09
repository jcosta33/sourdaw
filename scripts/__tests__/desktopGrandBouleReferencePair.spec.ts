import { describe, expect, it } from 'vitest';

import { compareGrandBouleReferencePair } from '../desktopGrandBouleReferencePair.ts';
import { canonicalReferenceFailureDigest } from '../diagnoseDesktopGrandBouleReference.ts';
import { type BuildReceipt } from '../proveDesktopFermenter.ts';

const rate = 48000;
const frames = 128 * 1125;
const period = 128;
const onset = 9600;
const omission = 48000 + 7200;
const epoch = 8_000_000_000n;

function captured({
    omit = false,
    omitAt = omission,
    omittedFrames = period,
    delayFrames = 0,
    driftFrames = 0,
    silence = false,
    badClock = false,
} = {}): Buffer {
    const blocks = frames / period;
    const pcmAt = 20 + blocks * 24;
    const bytes = Buffer.alloc(pcmAt + frames * 4);
    bytes.writeUInt32LE(0x31574247, 0);
    bytes.writeUInt32LE(rate, 4);
    bytes.writeUInt32LE(blocks, 8);
    bytes.writeUInt32LE(frames, 12);
    for (let block = 0; block < blocks; block++) {
        const offset = 20 + block * 24;
        const frame = block * period;
        bytes.writeBigUInt64LE(epoch + BigInt(Math.round((1e9 * (frame + delayFrames)) / rate)), offset);
        bytes.writeDoubleLE(frame + (badClock && frame > omission ? period : 0), offset + 8);
        bytes.writeUInt32LE(period, offset + 16);
    }
    for (let frame = 0; frame < frames; frame++) {
        const shift =
            driftFrames > 0 ? omittedFrames * Math.min(1, Math.max(0, (frame - omitAt) / driftFrames)) : omittedFrames;
        const toneFrame = frame + (omit && frame >= omitAt ? shift : 0);
        bytes.writeFloatLE(
            silence || frame < onset ? 0 : 0.06 * Math.sin((2 * Math.PI * 220 * (toneFrame - onset)) / rate),
            pcmAt + frame * 4
        );
    }
    return bytes;
}

describe('paired hosted Grand Boule reference', () => {
    it('reports matching breaks in two independently generated streams', () => {
        const result = compareGrandBouleReferencePair(
            captured({ omit: true }),
            captured({ omit: true, delayFrames: 256 })
        );
        expect(result.status).toBe('matching-phase-breaks');
        expect(result.source?.excursions).toHaveLength(1);
        expect(result.input?.excursions).toHaveLength(1);
        expect(result.source?.excursions[0]?.radians).toBeCloseTo(-2.597, 2);
        expect(result.source?.excursions[0]?.hostNs).toBeCloseTo((omission * 1e9) / rate, -4);
        expect(result.alignment?.inputDelayNs).toBeCloseTo((256 * 1e9) / rate, 0);
        expect(result.input?.blocks).toEqual([{ frames: 128, callbacks: 1125 }]);
    });

    it('reports an input-only break when the source stays continuous', () => {
        const result = compareGrandBouleReferencePair(captured(), captured({ omit: true, delayFrames: 256 }));
        expect(result).toMatchObject({
            status: 'input-only-phase-break',
            source: { excursions: [] },
        });
    });

    it.each([480, 7200])('keeps independent callback-sized breaks %i frames apart inconclusive', (separation) => {
        const result = compareGrandBouleReferencePair(
            captured({ omit: true }),
            captured({ omit: true, omitAt: omission + separation })
        );
        expect(result).toMatchObject({ status: 'inconclusive', reason: 'events-disagree' });
    });

    it('rejects measured phase steps inconsistent with every actual callback size', () => {
        const broken = captured({ omit: true, omittedFrames: 64 });
        const intact = captured();
        const both = compareGrandBouleReferencePair(broken, broken);
        const inputOnly = compareGrandBouleReferencePair(intact, broken);
        for (const result of [both, inputOnly]) {
            expect(result).toMatchObject({ status: 'inconclusive', reason: 'events-disagree' });
            expect(result.input?.blocks).toEqual([{ frames: 128, callbacks: 1125 }]);
            const [event] = result.input?.excursions ?? [];
            expect(event?.hostNs).toBeCloseTo((omission * 1e9) / rate, -4);
            expect(event?.radians).toBeCloseTo((64 * 2 * Math.PI * 220) / rate, 2);
        }
        expect(both.source?.excursions).toHaveLength(1);
        expect(inputOnly.source?.excursions).toEqual([]);
    });

    it('declines to time a gradual phase drift as an abrupt omission', () => {
        const gradual = captured({ omit: true, driftFrames: 960 });
        expect(compareGrandBouleReferencePair(gradual, gradual)).toMatchObject({
            status: 'inconclusive',
            source: { excursions: [{ hostNs: null }] },
            input: { excursions: [{ hostNs: null }] },
        });
    });

    it('reports an intact shared span and declines to classify missing tone or a broken clock', () => {
        const continuous = compareGrandBouleReferencePair(captured(), captured());
        expect(continuous.status).toBe('reference-continuous');
        expect(continuous.scoredWindow?.durationFrames).toBe(98304);
        expect(continuous.scoredWindow?.sourceStartNs).toBeGreaterThan(continuous.alignment?.sourceOnsetNs ?? 0);
        expect(compareGrandBouleReferencePair(captured({ silence: true }), captured()).reason).toBe(
            'onset-unavailable'
        );
        expect(compareGrandBouleReferencePair(captured(), captured({ badClock: true })).reason).toBe(
            'clock-or-window-invalid'
        );
    });
});

describe('reference witness canonical input', () => {
    const expected = { sourceSha: 'a'.repeat(40), runId: '48356460856', runAttempt: '1' };
    const build: BuildReceipt = {
        schemaVersion: 1,
        ...expected,
        payloadSha256: 'c'.repeat(64),
        executableSha256: 'd'.repeat(64),
    };
    const record = {
        schemaVersion: 1,
        expected,
        build,
        scope: 'packaged-grand-boule-output-audition',
        verdict: 'failed',
        failureCode: 'reference-continuity-invalid',
    };
    const bytes = (value: object) => Buffer.from(JSON.stringify(value));

    it('binds only the raw canonical reference failure for the exact signed attempt', () => {
        expect(canonicalReferenceFailureDigest(bytes(record), build)).toMatch(/^[a-f0-9]{64}$/u);
        expect(
            canonicalReferenceFailureDigest(bytes({ ...record, failureCode: 'receiver-integrity-invalid' }), build)
        ).toBeNull();
        expect(canonicalReferenceFailureDigest(bytes({ ...record, verdict: 'proven' }), build)).toBeNull();
        expect(
            canonicalReferenceFailureDigest(bytes({ ...record, failureCode: 'preview-did-not-release' }), build)
        ).toBeNull();
        expect(
            canonicalReferenceFailureDigest(
                bytes({ ...record, scope: 'packaged-grand-boule-buffer-comparison' }),
                build
            )
        ).toBeNull();
        expect(
            canonicalReferenceFailureDigest(bytes({ ...record, expected: { ...expected, runAttempt: '2' } }), build)
        ).toBeNull();
        expect(
            canonicalReferenceFailureDigest(
                bytes({ ...record, build: { ...build, payloadSha256: 'e'.repeat(64) } }),
                build
            )
        ).toBeNull();
    });
});
