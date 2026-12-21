import { describe, expect, it } from 'vitest';

import { readRepositoryLabelNames } from '../handbackTrackerIssue.ts';

function ghReturning(output: string) {
    const calls: string[][] = [];
    return {
        calls,
        gh: (args: string[]) => {
            calls.push(args);
            return output;
        },
    };
}

describe('handback plain label preflight read', () => {
    it('reads the live repository label names and checks the required plain name', () => {
        const { gh, calls } = ghReturning(JSON.stringify([{ name: 'bug' }, { name: 'tracking' }]));

        const names = readRepositoryLabelNames(gh);

        expect(names.has('tracking')).toBe(true);
        expect(names.has('needs-evidence')).toBe(false);
        expect(calls).toEqual([['label', 'list', '--repo', 'jcosta33/sourdaw', '--limit', '200', '--json', 'name']]);
    });

    it.each([
        ['a non-array', JSON.stringify({ name: 'tracking' })],
        ['a non-object row', JSON.stringify(['tracking'])],
        ['a null row', JSON.stringify([null])],
        ['a missing name', JSON.stringify([{ description: 'x' }])],
        ['an empty name', JSON.stringify([{ name: '' }])],
    ])('refuses malformed label list: %s', (_name, output) => {
        expect(() => readRepositoryLabelNames(() => output)).toThrow(/malformed/);
    });

    it('refuses invalid JSON', () => {
        expect(() => readRepositoryLabelNames(() => '{')).toThrow();
    });

    it('refuses a label list that reached the read limit as possibly truncated', () => {
        const atLimit = Array.from({ length: 200 }, (_, index) => ({ name: `label-${index}` }));
        const { gh } = ghReturning(JSON.stringify(atLimit));

        expect(() => readRepositoryLabelNames(gh)).toThrow(/200-label limit/);
    });
});
