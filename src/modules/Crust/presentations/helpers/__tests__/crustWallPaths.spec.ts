import { describe, expect, it } from 'vitest';

import { ceilingPath, loudnessPaths, targetPath, WALL_GRID_PATH, wallPaths } from '../crustWallPaths';

const row = (outputDb: number, reachDb = outputDb) => ({ outputDb, reachDb, reductionDb: reachDb - outputDb });

describe('wallPaths', () => {
    it('grows a row from the left end to its output level, with a cap at its end', () => {
        expect(wallPaths([row(-6)])).toEqual({ body: 'M80 14H512v3H80Z', cap: 'M511 14v3', cut: '' });
    });

    it('steps the rows four units down, leaving a gap where no reading fell', () => {
        const paths = wallPaths([row(-6), null, row(-12)]);

        expect(paths.cap).toBe('M511 14v3M403 22v3');
    });

    it('draws a cut of 0.3 dB past the row’s end, from the output to where it would have reached', () => {
        expect(wallPaths([row(-6, -5.7)]).cut).toBe('M513 14H517.4v3H513Z');
    });

    it('leaves out a cut under 0.3 dB', () => {
        expect(wallPaths([row(-6, -5.8)]).cut).toBe('');
    });

    it('draws no body for an output below the ruler, and keeps its cut', () => {
        expect(wallPaths([row(-100, -20)])).toEqual({ body: '', cap: '', cut: 'M81 14H260v3H81Z' });
    });
});

describe('the wall’s lines', () => {
    it('rules a gridline every 6 dB from -30 to +12', () => {
        expect(WALL_GRID_PATH.split('M').slice(1)).toEqual([
            '80.5 14V266',
            '188.5 14V266',
            '296.5 14V266',
            '404.5 14V266',
            '512.5 14V266',
            '620.5 14V266',
            '728.5 14V266',
            '836.5 14V266',
        ]);
    });

    it('stands the ceiling from the top of the screen to the last row', () => {
        expect(ceilingPath(-0.3)).toBe('M614.6 0V266');
    });

    it('stands the target across all three loudness bars', () => {
        expect(targetPath(-14)).toBe('M368 295V353');
    });
});

describe('loudnessPaths', () => {
    it('splits a bar where it passes the target', () => {
        expect(loudnessPaths(-7.3, -14, 304)).toEqual({ under: 'M80 304H368', over: 'M368 304H488.6' });
    });

    it('draws nothing over for a level short of the target, or with no target', () => {
        expect(loudnessPaths(-18, -14, 324)).toEqual({ under: 'M80 324H296', over: '' });
        expect(loudnessPaths(-7.3, null, 324)).toEqual({ under: 'M80 324H488.6', over: '' });
    });

    it('draws no bar for silence', () => {
        expect(loudnessPaths(-100, -14, 304)).toEqual({ under: '', over: '' });
    });
});
