import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const handlersDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryImport = /from\s+['"][^'"]*\/repositories\//u;

function isHandlerSource(path: string): boolean {
    return /\.tsx?$/u.test(path) && !/(^|\/)__tests__\//u.test(path) && !/\.spec\.tsx?$/u.test(path);
}

describe('Arrangement handlers', () => {
    it('read project state through use cases, never by importing a repository', () => {
        const sources = readdirSync(handlersDirectory, { recursive: true, encoding: 'utf8' }).filter(isHandlerSource);
        expect(sources.length).toBeGreaterThan(0);

        const offenders = sources.filter((source) =>
            repositoryImport.test(readFileSync(join(handlersDirectory, source), 'utf8'))
        );

        expect(offenders).toEqual([]);
    });
});
