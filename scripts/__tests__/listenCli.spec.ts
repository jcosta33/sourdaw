import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseListenArgs, UsageError } from '../listening/listenArgs.ts';
import { isPathInside, resolveRealPath } from '../listening/outputDirectory.ts';
import { writeWav } from '../listening/readWav.ts';
import { runListen } from '../listening/runListen.ts';

import { noise, SAMPLE_RATE } from './helpers/listenSignals.ts';

describe('listen arguments', () => {
    it('reads the documented options', () => {
        expect(
            parseListenArgs([
                'a.wav',
                '--out',
                'o',
                '--reference',
                'r.wav',
                '--scenario',
                's.json',
                '--capture',
                'live',
                '--title',
                'T',
            ])
        ).toEqual({
            input: 'a.wav',
            out: 'o',
            reference: 'r.wav',
            referenceCapture: null,
            scenario: 's.json',
            capture: 'live',
            title: 'T',
        });
    });

    it.each([
        [['--out', 'o']],
        [['a.wav']],
        [['a.wav', 'b.wav', '--out', 'o']],
        [['a.wav', '--out', 'o', '--scenario', 's.json']],
        [['a.wav', '--out', 'o', '--nonsense']],
    ])('refuses %j as a usage error', (argv) => {
        expect(() => parseListenArgs(argv)).toThrow(UsageError);
    });
});

describe('output directory guard', () => {
    it('knows containment by path segments, not string prefix', () => {
        expect(isPathInside('/repo/out', '/repo')).toBe(true);
        expect(isPathInside('/repo', '/repo')).toBe(true);
        expect(isPathInside('/repo-sibling/out', '/repo')).toBe(false);
        expect(isPathInside('/elsewhere', '/repo')).toBe(false);
    });

    it('resolves a directory that does not exist yet beneath an existing one', () => {
        const base = mkdtempSync(join(tmpdir(), 'listen-real-'));
        try {
            expect(resolveRealPath(join(base, 'a', 'b')).endsWith(join('a', 'b'))).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });
});

describe('listen command', () => {
    let work: string;

    beforeEach(() => {
        work = mkdtempSync(join(tmpdir(), 'listen-cli-'));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        rmSync(work, { recursive: true, force: true });
    });

    function writeCapture(name: string): string {
        const path = join(work, name);
        writeFileSync(path, writeWav({ sampleRate: SAMPLE_RATE, channels: [noise(1, 0.3, 1)], format: 'float32' }));
        return path;
    }

    function writeScenario(min: number): string {
        const path = join(work, 'scenario.json');
        writeFileSync(
            path,
            JSON.stringify({
                schema: 'sourdaw.listening-scenario/v1',
                id: 'cli-check',
                description: 'cli',
                fixture: { kind: 'template', template: 'demo-amber-crumb' },
                steps: [{ kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } }],
                expectations: [
                    { kind: 'threshold', id: 'loud-enough', capture: 'mix', metric: 'durationSeconds', min },
                ],
            })
        );
        return path;
    }

    it('writes the report, markdown and both spectrograms and exits 0 when expectations pass', () => {
        const input = writeCapture('capture.wav');
        const out = join(work, 'out');

        const code = runListen([
            input,
            '--out',
            out,
            '--reference',
            input,
            '--scenario',
            writeScenario(0.5),
            '--capture',
            'mix',
        ]);

        const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
        expect(code).toBe(0);
        expect(report).toMatchObject({ schema: 'sourdaw.listen-report/v1', sampleRate: SAMPLE_RATE, channels: 1 });
        expect(report.inputSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(report.durationSeconds).toBeCloseTo(1, 6);
        expect(report.comparison.lagSamples).toBe(0);
        expect(report.expectations).toMatchObject([{ id: 'loud-enough', passed: true }]);
        for (const name of ['report.md', 'spectrogram.png', 'difference-spectrogram.png']) {
            expect(existsSync(join(out, name))).toBe(true);
        }
        expect(readFileSync(join(out, 'report.md'), 'utf8')).toContain('PASS loud-enough');
    });

    it('exits 1 when an expectation fails and still writes the report', () => {
        const input = writeCapture('capture.wav');
        const out = join(work, 'out');

        const code = runListen([input, '--out', out, '--scenario', writeScenario(5), '--capture', 'mix']);

        expect(code).toBe(1);
        expect(readFileSync(join(out, 'report.md'), 'utf8')).toContain('FAIL loud-enough');
        expect(existsSync(join(out, 'difference-spectrogram.png'))).toBe(false);
    });

    it('exits 2 for unreadable input and for an undeclared capture', () => {
        const input = writeCapture('capture.wav');
        const garbage = join(work, 'garbage.wav');
        writeFileSync(garbage, 'not a wav file at all');

        expect(runListen([garbage, '--out', join(work, 'o1')])).toBe(2);
        expect(runListen([join(work, 'missing.wav'), '--out', join(work, 'o2')])).toBe(2);
        expect(
            runListen([input, '--out', join(work, 'o3'), '--scenario', writeScenario(0), '--capture', 'ghost'])
        ).toBe(2);
    });

    it('refuses an output directory inside the git checkout', () => {
        const input = writeCapture('capture.wav');
        const inside = join(dirname(fileURLToPath(import.meta.url)), 'listen-refused-output');

        const code = runListen([input, '--out', inside]);

        expect(code).toBe(2);
        expect(existsSync(inside)).toBe(false);
    });
});
