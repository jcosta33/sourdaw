// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
const cli = resolve('scripts/verifyDesktopReleaseAttachments.ts');
const entries = {
    'Sourdaw Setup 1.exe': 'installer',
    'source.tar.gz': 'source',
    'NOTICE.txt': 'legal',
    'evidence.json': 'proof',
};
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'desktop-attachments-'));
    roots.push(root);
    const stage = join(root, 'stage');
    mkdirSync(stage);
    for (const [name, bytes] of Object.entries(entries)) {
        writeFileSync(join(stage, name), bytes);
    }
    const plan = join(root, 'plan.json');
    const writePlan = (names: string[]) =>
        writeFileSync(plan, JSON.stringify({ schemaVersion: 1, attachments: names }));
    writePlan(Object.keys(entries));
    return { root, stage, plan, writePlan };
}
function run(stage: string, plan: string, preload?: string) {
    const nodeArgs = preload === undefined ? [] : ['--import', preload];
    return spawnSync(process.execPath, [...nodeArgs, cli, stage, plan], {
        encoding: 'utf8',
    });
}
function refusal(result: ReturnType<typeof run>, message: string) {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
}
afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});
it('reports the exact mixed set with on-disk sizes and hashes', () => {
    const { stage, plan } = fixture();
    const result = run(stage, plan);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
        schemaVersion: 1,
        attachments: Object.entries(entries).map(([name, bytes]) => ({
            name,
            size: Buffer.byteLength(bytes),
            sha256: createHash('sha256').update(bytes).digest('hex'),
        })),
    });
});
it('rejects missing and unexpected entries', () => {
    const { stage, plan } = fixture();
    rmSync(join(stage, 'NOTICE.txt'));
    refusal(run(stage, plan), 'NOTICE.txt');
    writeFileSync(join(stage, 'NOTICE.txt'), 'legal');
    writeFileSync(join(stage, 'extra'), 'x');
    refusal(run(stage, plan), 'extra');
});
it.each([
    [['source.tar.gz', 'source.tar.gz'], 'duplicate attachment name'],
    [['source.tar.gz', 'SOURCE.TAR.GZ'], 'duplicate attachment name'],
    [['../evil'], 'unsafe attachment name'],
    [['CON.txt'], 'unsafe attachment name'],
    [['bad;name'], 'unsafe attachment name'],
])('rejects invalid plan %j for its actual reason', (names, reason) => {
    const { stage, plan, writePlan } = fixture();
    writePlan(names);
    refusal(run(stage, plan), reason);
});
it('rejects a symlink as the staging root', () => {
    const { root, stage, plan } = fixture();
    const link = join(root, 'stage-link');
    symlinkSync(stage, link);
    refusal(run(link, plan), 'staging root must be a directory');
});
it('rejects a plan inside the stage, including through a parent alias', () => {
    const { root, stage } = fixture();
    const inside = join(stage, 'plan.json');
    writeFileSync(inside, JSON.stringify({ schemaVersion: 1, attachments: Object.keys(entries) }));
    refusal(run(stage, inside), 'plan must be outside staging directory');
    const alias = join(root, 'alias');
    symlinkSync(stage, alias);
    refusal(run(stage, join(alias, 'plan.json')), 'plan must be outside staging directory');
});
it.each(['directory', 'symlink', 'empty'])('rejects %s entries', (kind) => {
    const { stage, plan } = fixture();
    const path = join(stage, 'source.tar.gz');
    rmSync(path);
    if (kind === 'directory') {
        mkdirSync(path);
    } else if (kind === 'symlink') {
        symlinkSync(join(stage, 'NOTICE.txt'), path);
    } else {
        writeFileSync(path, '');
    }
    refusal(run(stage, plan), 'source.tar.gz');
});
it.each([2_147_483_648, 2_147_483_649])('rejects sparse %i-byte files before streaming', (size) => {
    const { root, stage, plan } = fixture();
    const target = join(stage, 'source.tar.gz');
    const preload = join(root, 'preload.mjs');
    writeFileSync(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    if (path === ${JSON.stringify(target)}) {
        file.createReadStream = () => { throw Error('stream sentinel'); };
    }
    return file;
};
syncBuiltinESMExports();
`
    );
    refusal(run(stage, plan, preload), 'stream sentinel');
    truncateSync(target, size);
    const result = run(stage, plan, preload);
    refusal(result, 'source.tar.gz: GitHub release assets must be smaller than 2 GiB');
    expect(result.stderr).not.toContain('stream sentinel');
});

it('rejects same-length replacement before opening the captured attachment', () => {
    const { root, stage, plan } = fixture();
    const target = join(stage, 'source.tar.gz');
    const preload = join(root, 'replace.mjs');
    writeFileSync(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
    if (path === ${JSON.stringify(target)}) {
        await fs.rename(path, ${JSON.stringify(join(root, 'retired'))});
        await fs.writeFile(path, 'SOURCE');
    }
    const file = await open(path, ...args);
    if (path === ${JSON.stringify(target)}) {
        file.createReadStream = () => { throw Error('stream sentinel'); };
    }
    return file;
};
syncBuiltinESMExports();
`
    );
    const result = run(stage, plan, preload);
    refusal(result, 'source.tar.gz: attachment changed');
    expect(result.stderr).not.toContain('stream sentinel');
});
it('rejects an in-place same-length rewrite while streaming', () => {
    const { root, stage, plan } = fixture();
    const target = join(stage, 'source.tar.gz');
    writeFileSync(target, Buffer.alloc(131072, 1));
    const preload = join(root, 'rewrite.mjs');
    writeFileSync(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    if (path === ${JSON.stringify(target)}) {
        const read = file.createReadStream.bind(file);
        file.createReadStream = (...options) => {
            const stream = read(...options);
            stream.once('data', () => process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(target)}, Buffer.alloc(131072, 2)));
            return stream;
        };
    }
    return file;
};
syncBuiltinESMExports();
`
    );
    refusal(run(stage, plan, preload), 'source.tar.gz: attachment changed');
});

it('rechecks an earlier attachment after a later attachment is read', () => {
    const { root, stage, plan } = fixture();
    const earlier = join(stage, 'Sourdaw Setup 1.exe');
    const later = join(stage, 'source.tar.gz');
    const preload = join(root, 'later.mjs');
    writeFileSync(
        preload,
        `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    if (path === ${JSON.stringify(later)}) {
        const read = file.createReadStream.bind(file);
        file.createReadStream = (...options) => {
            const stream = read(...options);
            stream.once('data', () => process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(earlier)}, 'INSTALLER'));
            return stream;
        };
    }
    return file;
};
syncBuiltinESMExports();
`
    );
    refusal(run(stage, plan, preload), 'Sourdaw Setup 1.exe: attachment changed');
});
