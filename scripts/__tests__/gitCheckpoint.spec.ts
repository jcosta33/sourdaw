import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { expect, it } from 'vitest';

it.skipIf(process.platform === 'win32')('returns the conventional exit status when Git is terminated', () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-'));
    const git = join(root, 'git');

    try {
        writeFileSync(git, '#!/bin/sh\nkill -TERM $$\n');
        chmodSync(git, 0o700);

        const result = spawnSync(process.execPath, [resolve('scripts/gitCheckpoint.ts'), 'add', '--', 'song'], {
            env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}` },
            encoding: 'utf8',
            timeout: 10000,
        });

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(143);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
