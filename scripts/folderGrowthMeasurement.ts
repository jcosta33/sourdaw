import { pathToFileURL } from 'node:url';

import { readSizeTrees } from './prSizeMeasurement.ts';

type Counts = { production: number; test: number; generated: number };

type Band = 'normal' | 'consider cohesion' | 'warn' | 'architecture review' | 'candidate default block' | 'critical';

type DirectoryRow = { directory: string; before: Counts; after: Counts; band?: Band; candidateBlock?: true };

type Entry = ReturnType<typeof readSizeTrees>['base']['entries'][number];

function countDirectories(entries: readonly Entry[]): Map<string, Counts> {
    const directories = new Map<string, Counts>();
    for (const entry of entries) {
        if (!entry.source) {
            continue;
        }
        const slash = entry.path.lastIndexOf('/');
        const directory = slash < 0 ? '.' : entry.path.slice(0, slash);
        const counts = directories.get(directory) ?? { production: 0, test: 0, generated: 0 };
        if (entry.generated) {
            counts.generated++;
        } else if (entry.category === 'production') {
            counts.production++;
        } else if (entry.category === 'test') {
            counts.test++;
        } else {
            throw new Error('source entry has an invalid category');
        }
        directories.set(directory, counts);
    }
    return directories;
}

function band(total: number): Band {
    if (total <= 20) {
        return 'normal';
    }
    if (total <= 30) {
        return 'consider cohesion';
    }
    if (total <= 39) {
        return 'warn';
    }
    if (total <= 59) {
        return 'architecture review';
    }
    if (total <= 99) {
        return 'candidate default block';
    }
    return 'critical';
}

function measureFolderGrowth(baseTree: string, candidateTree: string) {
    const trees = readSizeTrees(baseTree, candidateTree);
    if (trees.base.tree !== baseTree || trees.candidate.tree !== candidateTree) {
        throw new Error('expected full tree IDs');
    }
    const before = countDirectories(trees.base.entries);
    const after = countDirectories(trees.candidate.entries);
    const names = [...new Set([...before.keys(), ...after.keys()])].sort();
    const directories: DirectoryRow[] = [];
    for (const directory of names) {
        const old = before.get(directory) ?? { production: 0, test: 0, generated: 0 };
        const next = after.get(directory) ?? { production: 0, test: 0, generated: 0 };
        if (old.production === next.production && old.test === next.test && old.generated === next.generated) {
            continue;
        }
        const oldTotal = old.production + old.test + old.generated;
        const nextTotal = next.production + next.test + next.generated;
        const row: DirectoryRow = { directory, before: old, after: next };
        if (nextTotal > oldTotal) {
            row.band = band(nextTotal);
            if (row.band === 'candidate default block' || row.band === 'critical') {
                row.candidateBlock = true;
            }
        }
        directories.push(row);
    }
    return { baseTree, candidateTree, directories };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (process.argv.length !== 4) {
            throw new Error('expected exactly two full tree IDs');
        }
        const result = measureFolderGrowth(process.argv[2]!, process.argv[3]!);
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
