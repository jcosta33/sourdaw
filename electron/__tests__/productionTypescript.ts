import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Time allowed for a case that reads a whole production tree. The read is
 * thousands of files, so on a loaded disk it can take minutes where CI takes
 * a second; under the default 5 s timeout that reads as a failure of the check
 * rather than a slow disk.
 */
export const WHOLE_TREE_SCAN_TIMEOUT_MS = 300_000;

const CONCURRENT_READS = 8;

const isProductionTypescript = (name: string): boolean =>
    (name.endsWith('.ts') || name.endsWith('.tsx')) &&
    !name.includes('.spec.') &&
    !name.includes('.stories.') &&
    !name.includes('.e2e.');

/**
 * Every production TypeScript path under a directory. Specs, stories and E2E
 * files are excluded, and so are `__tests__` folders and the shell's `out`
 * build: a mention only a test or a build output carries is not a caller.
 *
 * `skip` is per-call rather than baked in, because callers want opposite
 * things from an exclusion. In the `src` caller scan an excluded file makes
 * the check stricter; in the `electron` renderer-import pin an excluded file
 * can only hide a breach. A skip shared by both — and keyed on a bare filename
 * rather than on the one path it means to exclude — would silently exempt any
 * shell file that happened to carry that name from the pin.
 */
function* productionTypescriptPaths(
    directory: string,
    skip: (path: string) => boolean = () => false
): Generator<string> {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === '__tests__' || entry.name === 'out') {
            continue;
        }
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            yield* productionTypescriptPaths(path, skip);
        } else if (isProductionTypescript(entry.name) && !skip(path)) {
            yield path;
        }
    }
}

/**
 * What `keep` returns for each production source under a directory, in path
 * order, dropping `undefined`. A few readers share one lazy path iterator, so
 * the scan neither serializes every read nor blocks the test runner's event
 * loop for the whole walk, and holds only what `keep` returns.
 */
export async function scanProductionSources<T>(
    directory: string,
    keep: (path: string, source: string) => T | undefined,
    skip?: (path: string) => boolean
): Promise<T[]> {
    const paths = productionTypescriptPaths(directory, skip);
    const batches = await Promise.all(
        Array.from({ length: CONCURRENT_READS }, async () => {
            const kept: { path: string; value: T }[] = [];
            for (const path of paths) {
                const value = keep(path, await readFile(path, 'utf8'));
                if (value !== undefined) {
                    kept.push({ path, value });
                }
            }
            return kept;
        })
    );
    return batches
        .flat()
        .sort((left, right) => left.path.localeCompare(right.path))
        .map(({ value }) => value);
}

/** Every production source under a directory, concatenated in path order. */
export async function readProductionTypescript(directory: string, skip?: (path: string) => boolean): Promise<string> {
    const sources = await scanProductionSources(directory, (_path, source) => source, skip);
    return sources.join('\n');
}
