import { lstat, readdir } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';

import {
    checkReleaseAssetLimit,
    hashChunks,
    openRegularFile,
    readCandidateFile,
    readFileChunks,
} from './desktopReleaseFile.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

const MAX_PLAN_BYTES = 16 * 1024;
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function snapshot(path: string) {
    const stat = await lstat(path, { bigint: true });
    return {
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        mtime: stat.mtimeNs,
        ctime: stat.ctimeNs,
        nlink: stat.nlink,
        regular: stat.isFile(),
    };
}
function same(a: Snapshot, b: Snapshot): boolean {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mode === b.mode &&
        a.size === b.size &&
        a.mtime === b.mtime &&
        a.ctime === b.ctime &&
        a.nlink === b.nlink &&
        a.regular === b.regular
    );
}
function safeName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^[A-Za-z0-9_](?:[A-Za-z0-9_. -]*[A-Za-z0-9_-])?$/u.test(value) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value)
    );
}
function fail(message: string): never {
    throw new Error(message);
}
async function plan(path: string): Promise<string[]> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of readCandidateFile(dirname(path), basename(path))) {
        chunks.push(chunk);
        size += chunk.length;
    }
    if (size > MAX_PLAN_BYTES) fail('plan exceeds 16384 bytes');
    const value: unknown = parseJsonWithUniqueKeys(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
        'plan'
    );
    if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        Object.keys(value).length !== 2 ||
        !('schemaVersion' in value) ||
        value.schemaVersion !== 1 ||
        !('attachments' in value) ||
        !Array.isArray(value.attachments) ||
        value.attachments.length === 0
    )
        fail('invalid attachment plan');
    const names: string[] = [];
    const seen = new Set<string>();
    for (const name of value.attachments) {
        if (!safeName(name)) fail(`unsafe attachment name: ${JSON.stringify(name)}`);
        if (seen.has(name.toLowerCase())) fail(`duplicate attachment name: ${JSON.stringify(name)}`);
        seen.add(name.toLowerCase());
        names.push(name);
    }
    return names;
}
async function census(root: string, names: string[]) {
    const actual = await readdir(root);
    const expected = new Set(names);
    for (const name of names) if (!actual.includes(name)) fail(`${name}: missing attachment`);
    for (const name of actual) if (!expected.has(name)) fail(`unexpected attachment: ${JSON.stringify(name)}`);
}
async function verify(root: string, names: string[]) {
    const directory = await snapshot(root);
    await census(root, names);
    const initial = new Map<string, Snapshot>();
    for (const name of names) {
        const stat = await snapshot(join(root, name));
        if (!stat.regular) fail(`${name}: expected a regular file`);
        checkReleaseAssetLimit(name, stat.size);
        if (stat.size === 0n) fail(`${name}: attachment is empty`);
        initial.set(name, stat);
    }
    const attachments = [];
    for (const name of names) {
        const path = join(root, name);
        const expected = initial.get(name);
        if (expected === undefined) fail(`${name}: missing snapshot`);
        const file = await openRegularFile(path, name);
        try {
            const stat = await file.stat({ bigint: true });
            const opened = {
                dev: stat.dev,
                ino: stat.ino,
                mode: stat.mode,
                size: stat.size,
                mtime: stat.mtimeNs,
                ctime: stat.ctimeNs,
                nlink: stat.nlink,
                regular: stat.isFile(),
            };
            if (!same(expected, opened) || !same(expected, await snapshot(path))) fail(`${name}: attachment changed`);
            const result = await hashChunks(readFileChunks(file, name, Number(expected.size)));
            const after = await file.stat({ bigint: true });
            const finished = {
                dev: after.dev,
                ino: after.ino,
                mode: after.mode,
                size: after.size,
                mtime: after.mtimeNs,
                ctime: after.ctimeNs,
                nlink: after.nlink,
                regular: after.isFile(),
            };
            if (
                result.size !== Number(expected.size) ||
                !same(expected, finished) ||
                !same(expected, await snapshot(path))
            )
                fail(`${name}: attachment changed`);
            attachments.push({ name, ...result });
        } finally {
            await file.close();
        }
    }
    await census(root, names);
    for (const name of names) {
        const expected = initial.get(name);
        if (expected === undefined || !same(expected, await snapshot(join(root, name))))
            fail(`${name}: attachment changed`);
    }
    if (!same(directory, await snapshot(root))) fail('staging directory changed');
    return { schemaVersion: 1, attachments };
}
async function main() {
    const [directory, planPath, ...extra] = process.argv.slice(2);
    if (directory === undefined || planPath === undefined || extra.length > 0)
        fail('usage: verifyDesktopReleaseAttachments <staging-dir> <plan.json>');
    const root = resolve(directory);
    const names = await plan(resolve(planPath));
    console.log(JSON.stringify(await verify(root, names)));
}
main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
