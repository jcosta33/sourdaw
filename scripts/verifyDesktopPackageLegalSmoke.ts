import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { assertExportIdentity, readExport, validateFiles } from './assembleDesktopLegalNotices.ts';
import { checkReleaseAssetLimit, hashChunks, openRegularFile, readFileChunks } from './desktopReleaseFile.ts';
import { FORMATS, parseFormat, type Format } from './smokeDesktopPackage.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateLegalSmoke(
    receipt: unknown,
    payload: unknown,
    format: Format,
    head: string,
    name: string,
    sha256: string
) {
    const target = FORMATS[format];
    assert(record(receipt) && receipt.status === 'passed', 'package smoke did not pass');
    assert(
        receipt.head === head &&
            receipt.format === format &&
            receipt.platform === target.platform &&
            receipt.arch === target.arch,
        'smoke receipt identity mismatch'
    );
    assert(
        record(receipt.artifact) && receipt.artifact.name === name && receipt.artifact.sha256 === sha256,
        'smoke package identity mismatch'
    );
    assert(
        record(receipt.runtimeProvenance) && Array.isArray(receipt.runtimeProvenance.files),
        'missing runtime provenance'
    );
    const prefix = target.platform === 'darwin' ? 'Contents/Resources/legal/' : 'resources/legal/';
    const legalFiles: [string, string][] = [];
    for (const file of receipt.runtimeProvenance.files) {
        assert(
            record(file) && typeof file.path === 'string' && typeof file.sha256 === 'string',
            'invalid runtime provenance'
        );
        if (file.path.startsWith(prefix)) {
            assert.match(file.sha256, /^[0-9a-f]{64}$/u, 'invalid legal digest');
            legalFiles.push([file.path, file.sha256]);
        }
    }
    assert(
        legalFiles.length > 0 && new Set(legalFiles.map(([path]) => path)).size === legalFiles.length,
        'invalid legal provenance census'
    );
    const asset = { target: { ...target, format }, name, sha256, legalFiles: new Map(legalFiles) };
    assertExportIdentity(payload, asset, head);
    validateFiles(payload.files, asset, { total: 0 });
    return {
        head,
        format,
        platform: target.platform,
        arch: target.arch,
        artifact: { name, sha256 },
        legalFiles: legalFiles.length,
        status: 'passed',
    };
}

async function runLegalSmoke(format: Format, output: string) {
    const head = process.env.SOURDAW_PACKAGE_HEAD;
    assert(head !== undefined && /^[0-9a-f]{40}$/u.test(head), 'expected pinned package head');
    const target = FORMATS[format];
    const packageDirectory = resolve('release/desktop');
    const names = (await readdir(packageDirectory)).filter((name) => name.endsWith(target.extension));
    assert(names.length === 1, `expected exactly one ${target.extension} package`);
    const name = names[0]!;
    const { file, metadata } = await openRegularFile(join(packageDirectory, name), name);
    let sha256: string;
    try {
        checkReleaseAssetLimit(name, metadata.size);
        const hash = await hashChunks(readFileChunks(file, name, Number(metadata.size)));
        assert(BigInt(hash.size) === metadata.size, 'package size changed while hashing');
        sha256 = hash.sha256;
    } finally {
        await file.close();
    }
    const destination = resolve(output);
    await mkdir(destination, { recursive: true });
    const scratch = await mkdtemp(join(dirname(destination), `${basename(destination)}-legal-`));
    try {
        const result = spawnSync(
            process.execPath,
            ['scripts/smokeDesktopPackage.ts', format, scratch, '--export-legal', sha256],
            {
                stdio: 'inherit',
            }
        );
        const receiptPath = join(scratch, `${format}.json`);
        if (format !== 'appimage') {
            try {
                await copyFile(receiptPath, join(destination, `${format}.json`));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    throw error;
                }
            }
        }
        if (result.error) {
            throw result.error;
        }
        assert(result.status === 0, 'legal export producer failed');
        const receipt = parseJsonWithUniqueKeys<unknown>(await readFile(receiptPath, 'utf8'), 'smoke receipt');
        const payload = await readExport(scratch, `legal-${format}-${sha256}.json`);
        const evidence = validateLegalSmoke(receipt, payload, format, head, name, sha256);
        await writeFile(join(destination, `${format}-legal.json`), `${JSON.stringify(evidence, null, 2)}\n`);
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    }
}
if (import.meta.main) {
    const [format, output, ...extra] = process.argv.slice(2);
    assert(output !== undefined && extra.length === 0, 'Expected format and receipt directory');
    await runLegalSmoke(parseFormat(format), output);
}
