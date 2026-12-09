import type { BigIntStats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
    MAX_JSON_BYTES,
    checkReleaseAssetLimit,
    hashChunks,
    openRegularFile,
    readCandidateFile,
    readFileChunks,
} from './desktopReleaseFile.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

function same(a: BigIntStats, b: BigIntStats): boolean {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mode === b.mode &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs &&
        a.nlink === b.nlink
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
    if (size > MAX_JSON_BYTES) {
        fail('plan exceeds 16384 bytes');
    }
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
    ) {
        fail('invalid attachment plan');
    }
    const names: string[] = [];
    const seen = new Set<string>();
    for (const name of value.attachments) {
        if (!safeName(name)) {
            fail(`unsafe attachment name: ${JSON.stringify(name)}`);
        }
        if (seen.has(name.toLowerCase())) {
            fail(`duplicate attachment name: ${JSON.stringify(name)}`);
        }
        seen.add(name.toLowerCase());
        names.push(name);
    }
    return names;
}
async function census(root: string, names: string[]) {
    const actual = await readdir(root);
    const expected = new Set(names);
    for (const name of names) {
        if (!actual.includes(name)) {
            fail(`${name}: missing attachment`);
        }
    }
    for (const name of actual) {
        if (!expected.has(name)) {
            fail(`unexpected attachment: ${JSON.stringify(name)}`);
        }
    }
}
async function verify(root: string, names: string[]) {
    const directory = await lstat(root, { bigint: true });
    if (!directory.isDirectory()) {
        fail('staging root must be a directory');
    }
    await census(root, names);
    const initial = [];
    for (const name of names) {
        const path = join(root, name);
        const stat = await lstat(path, { bigint: true });
        if (!stat.isFile()) {
            fail(`${name}: expected a regular file`);
        }
        checkReleaseAssetLimit(name, stat.size);
        if (stat.size === 0n) {
            fail(`${name}: attachment is empty`);
        }
        initial.push({ name, path, stat });
    }
    const attachments = [];
    for (const { name, path, stat } of initial) {
        const { file, metadata } = await openRegularFile(path, name);
        try {
            if (!same(stat, metadata) || !same(stat, await lstat(path, { bigint: true }))) {
                fail(`${name}: attachment changed`);
            }
            const result = await hashChunks(readFileChunks(file, name, Number(stat.size)));
            if (
                result.size !== Number(stat.size) ||
                !same(stat, await file.stat({ bigint: true })) ||
                !same(stat, await lstat(path, { bigint: true }))
            ) {
                fail(`${name}: attachment changed`);
            }
            attachments.push({ name, ...result });
        } finally {
            await file.close();
        }
    }
    await census(root, names);
    for (const { name, path, stat } of initial) {
        if (!same(stat, await lstat(path, { bigint: true }))) {
            fail(`${name}: attachment changed`);
        }
    }
    if (!same(directory, await lstat(root, { bigint: true }))) {
        fail('staging directory changed');
    }
    return { schemaVersion: 1, attachments };
}

async function main() {
    const [directory, planPath, ...extra] = process.argv.slice(2);
    if (directory === undefined || planPath === undefined || extra.length > 0) {
        fail('usage: verifyDesktopReleaseAttachments <staging-dir> <plan.json>');
    }
    const root = resolve(directory);
    const directoryStat = await lstat(root, { bigint: true });
    if (!directoryStat.isDirectory()) {
        fail('staging root must be a directory');
    }
    const canonicalRoot = await realpath(root);
    const canonicalPlanParent = await realpath(dirname(resolve(planPath)));
    const planParentRelative = relative(canonicalRoot, canonicalPlanParent);
    if (
        planParentRelative === '' ||
        (!isAbsolute(planParentRelative) && planParentRelative !== '..' && !planParentRelative.startsWith(`..${sep}`))
    ) {
        fail('plan must be outside staging directory');
    }
    const names = await plan(resolve(planPath));
    console.log(JSON.stringify(await verify(root, names)));
}
main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
