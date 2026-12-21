// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { type CoverageEntry, executedSourceFiles } from '../e2eCoverageRecord';

const ORIGIN = 'http://127.0.0.1:5402';

function entry(path: string, source: string, functions: Array<[start: number, end: number, count: number]>) {
    return {
        url: `${ORIGIN}${path}`,
        source,
        functions: functions.map(([startOffset, endOffset, count]) => ({
            ranges: [{ startOffset, endOffset, count }],
        })),
    } satisfies CoverageEntry;
}

const SOURCE = 'x'.repeat(100);

describe('executedSourceFiles', () => {
    it.each([
        ['excludes a file whose top-level body alone ran', [entry('/src/a.ts', SOURCE, [[0, 100, 1]])], [], 1],
        [
            'includes a file in which a function ran',
            [
                entry('/src/a.ts', SOURCE, [
                    [0, 100, 1],
                    [10, 40, 3],
                ]),
            ],
            ['src/a.ts'],
            1,
        ],
        [
            'excludes a file whose functions were never called',
            [
                entry('/src/a.ts', SOURCE, [
                    [0, 100, 1],
                    [10, 40, 0],
                ]),
            ],
            [],
            1,
        ],
        [
            'counts a function that starts at offset zero without spanning the source',
            [
                entry('/src/a.ts', SOURCE, [
                    [0, 100, 1],
                    [0, 30, 1],
                ]),
            ],
            ['src/a.ts'],
            1,
        ],
        [
            'identifies the top-level body by its span, not its position',
            [
                entry('/src/a.ts', SOURCE, [
                    [10, 40, 0],
                    [0, 100, 1],
                ]),
            ],
            [],
            1,
        ],
        [
            'strips query strings and fragments and decodes the path',
            [
                entry('/src/My%20Panel.tsx?t=1712&import', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
                entry('/src/b.ts#hash', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 2],
                ]),
            ],
            ['src/My Panel.tsx', 'src/b.ts'],
            2,
        ],
        [
            'ignores paths outside /src/',
            [
                entry('/node_modules/.vite/deps/react.js?v=1', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
                entry('/@vite/client', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
                entry('/srcx/a.ts', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
            ],
            [],
            0,
        ],
        [
            'ignores app paths on another origin',
            [
                {
                    ...entry('/src/a.ts', SOURCE, [
                        [0, 100, 1],
                        [5, 9, 1],
                    ]),
                    url: 'http://127.0.0.1:9999/src/a.ts',
                },
            ],
            [],
            0,
        ],
        [
            'merges repeated scripts of one file into one sorted list',
            [
                entry('/src/z.ts?t=2', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
                entry('/src/a.ts', SOURCE, [
                    [0, 100, 1],
                    [5, 9, 1],
                ]),
                entry('/src/z.ts?t=1', SOURCE, [[0, 100, 1]]),
            ],
            ['src/a.ts', 'src/z.ts'],
            2,
        ],
    ] satisfies Array<[string, CoverageEntry[], string[], number]>)('%s', (_name, entries, expected, loadedSources) => {
        expect(executedSourceFiles(entries, ORIGIN)).toEqual({
            loadedSources,
            executedFiles: expected,
            unmeasured: [],
        });
    });

    it('reports app sources returned without their source text as unmeasured', () => {
        const { source: _source, ...withoutSource } = entry('/src/a.ts', SOURCE, [
            [0, 100, 1],
            [5, 9, 1],
        ]);

        expect(executedSourceFiles([withoutSource], ORIGIN)).toEqual({
            loadedSources: 1,
            executedFiles: [],
            unmeasured: ['src/a.ts'],
        });
    });
});
