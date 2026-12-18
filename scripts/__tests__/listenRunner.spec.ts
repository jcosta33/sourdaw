import { describe, expect, it } from 'vitest';

import { parseDeviceName } from '../listening/runner/audioDevices.ts';
import { HarnessError } from '../listening/runner/harnessError.ts';
import { classifyLock } from '../listening/runner/lockFile.ts';
import { parseLoopRegionLabel, parsePlayheadBeat } from '../listening/runner/playheadText.ts';
import { diffSnapshots, type LocationSnapshot } from '../listening/runner/registryVerification.ts';
import { barToBeat, beatForX, fitCalibration, loopDragXs, xForBeat } from '../listening/runner/rulerCalibration.ts';
import { runDirectoryName } from '../listening/runner/runDirectory.ts';
import { parseRunnerArgs, worstExitCode } from '../listening/runner/runnerArgs.ts';
import { templateDisplayName } from '../listening/runner/templates.ts';
import { joinAndTrim } from '../listening/runner/windowJoin.ts';

const HOLDER = { pid: 4242, startedAt: '2026-12-18T00:00:00.000Z', scenario: 'amber-crumb-transport' };

describe('live capture lock', () => {
    it('reads a live holder and a dead holder from the same file', () => {
        const text = JSON.stringify(HOLDER);

        expect(classifyLock(text, () => true)).toEqual({ kind: 'live', holder: HOLDER });
        expect(classifyLock(text, () => false)).toEqual({ kind: 'stale', holder: HOLDER });
    });

    it('asks the probe about the pid in the file', () => {
        const asked: number[] = [];

        classifyLock(JSON.stringify(HOLDER), (pid) => {
            asked.push(pid);
            return true;
        });

        expect(asked).toEqual([4242]);
    });

    it.each(['', 'not json', '{"pid":"7"}', '{"pid":0,"startedAt":"x","scenario":"y"}'])(
        'never calls %j a stale lock',
        (text) => {
            expect(classifyLock(text, () => false).kind).toBe('unreadable');
        }
    );
});

describe('device names', () => {
    it('trims the newline SwitchAudioSource prints and refuses an empty name', () => {
        expect(parseDeviceName('BlackHole 2ch\n')).toBe('BlackHole 2ch');
        expect(() => parseDeviceName('\n')).toThrow(HarnessError);
    });
});

describe('playhead text', () => {
    it('turns bar.beat.tick into beats at 480 ticks per beat in 4/4', () => {
        expect(parsePlayheadBeat('Bars1.1.000')).toBe(0);
        expect(parsePlayheadBeat('Bars25.1.000')).toBe(96);
        expect(parsePlayheadBeat('Bars3.2.240')).toBe(8 + 1 + 0.5);
        expect(parsePlayheadBeat('00:12.345')).toBeNull();
    });

    it('reads the loop beats from the export range label', () => {
        expect(
            parseLoopRegionLabel('Whole project Loop region (beat 96.00 → 112.00) Marquee selection (none)')
        ).toEqual({
            startBeat: 96,
            endBeat: 112,
        });
        expect(parseLoopRegionLabel('Loop region (set a loop first)')).toBeNull();
    });
});

describe('ruler calibration', () => {
    it('fits two readings and maps beats to pixels and back', () => {
        const calibration = fitCalibration({ x: 100, beat: 20 }, { x: 600, beat: 220 });

        expect(calibration.beatsPerPixel).toBeCloseTo(0.4, 12);
        expect(beatForX(calibration, 350)).toBeCloseTo(120, 9);
        expect(xForBeat(calibration, 96)).toBeCloseTo(290, 9);
    });

    it('refuses readings that do not describe an increasing ruler', () => {
        expect(() => fitCalibration({ x: 10, beat: 5 }, { x: 10, beat: 9 })).toThrow(HarnessError);
        expect(() => fitCalibration({ x: 10, beat: 9 }, { x: 20, beat: 5 })).toThrow(/not increasing/);
    });

    it('drags half a beat inside both loop boundaries and maps bars with an exclusive end', () => {
        const calibration = { beatsPerPixel: 0.25, offsetBeats: 0 };

        const { startX, endX } = loopDragXs(calibration, barToBeat(25), barToBeat(29));

        expect(barToBeat(25)).toBe(96);
        expect(barToBeat(29)).toBe(112);
        expect(startX).toBeCloseTo(386, 9);
        expect(endX).toBeCloseTo(446, 9);
        expect(() => loopDragXs(calibration, 8, 8)).toThrow(HarnessError);
    });
});

describe('run directory and arguments', () => {
    it('names a run by its UTC timestamp without characters a path dislikes', () => {
        expect(runDirectoryName(new Date('2026-12-18T01:23:45.678Z'))).toBe('2026-12-18T01-23-45-678Z');
    });

    it('needs a scenario and --out, and keeps every scenario in order', () => {
        expect(parseRunnerArgs(['a.json', 'b.json', '--out', '/x'])).toEqual({
            scenarios: ['a.json', 'b.json'],
            out: '/x',
        });
        expect(() => parseRunnerArgs(['--out', '/x'])).toThrow(/at least one scenario/);
        expect(() => parseRunnerArgs(['a.json'])).toThrow(/--out is required/);
    });

    it('lets a harness failure outrank a failed expectation', () => {
        expect(worstExitCode([0, 1, 2])).toBe(2);
        expect(worstExitCode([0, 1])).toBe(1);
        expect(worstExitCode([0])).toBe(0);
    });

    it('knows only the four demo templates', () => {
        expect(templateDisplayName('demo-amber-crumb')).toBe('Amber Crumb');
        expect(() => templateDisplayName('blank')).toThrow(/Unsupported fixture template/);
    });
});

function location(
    path: string,
    entries: LocationSnapshot['entries'],
    registrySha256: string | null = null
): LocationSnapshot {
    return { path, exists: true, entries, registrySha256 };
}

describe('registry verification', () => {
    const entry = { name: 'plugin-registry.json', size: 10, mtimeMs: 1, directory: false };

    it('reports nothing when a location is unchanged', () => {
        const before = [location('/a', [entry], 'abc')];

        expect(diffSnapshots(before, [location('/a', [entry], 'abc')])).toEqual([]);
    });

    it('names a changed registry, an added file and a vanished location', () => {
        const before = [location('/a', [entry], 'abc'), location('/b', [])];
        const after = [
            location(
                '/a',
                [
                    { ...entry, size: 11 },
                    { name: 'new', size: 1, mtimeMs: 2, directory: false },
                ],
                'def'
            ),
            { path: '/b', exists: false, entries: [], registrySha256: null },
        ];

        const problems = diffSnapshots(before, after);

        expect(problems).toEqual(
            expect.arrayContaining([
                '/a/plugin-registry.json: sha256 changed',
                expect.stringContaining('/a: new (1 bytes, mtime 2) was added'),
                expect.stringContaining('became plugin-registry.json (11 bytes'),
                '/b: was removed',
            ])
        );
    });
});

describe('capture windows', () => {
    it('joins consecutive windows and trims to the requested frames', () => {
        const joined = joinAndTrim([Float32Array.of(1, 2, 3), Float32Array.of(4, 5, 6)], 5);

        expect(Array.from(joined)).toEqual([1, 2, 3, 4, 5]);
    });
});
