import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { checkCandidateFiles, openRegularFile, readFileChunks } from './desktopReleaseFile.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';
import { verifyManifestAssets } from './verifyDesktopReleaseAssets.ts';

export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string): never {
    throw new Error(message);
}
function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
    return record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function canonicalPath(path: string): boolean {
    return (
        path.length > 0 &&
        path
            .split('/')
            .every(
                (part) =>
                    part.length > 0 &&
                    part !== '.' &&
                    part !== '..' &&
                    !/[\\\\:<>"|?*]/u.test(part) &&
                    Array.from(part).every((char) => char.charCodeAt(0) >= 32) &&
                    !/[. ]$/u.test(part) &&
                    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)
            )
    );
}
export async function readExport(root: string, name: string): Promise<unknown> {
    const { file, metadata } = await openRegularFile(join(root, name), name);
    try {
        if (metadata.size > BigInt(MAX_EXPORT_BYTES)) {
            fail(`${name}: export too large`);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of readFileChunks(file, name, MAX_EXPORT_BYTES)) {
            size += chunk.length;
            if (size > MAX_EXPORT_BYTES) {
                fail(`${name}: export too large`);
            }
            chunks.push(chunk);
        }
        return parseJsonWithUniqueKeys<unknown>(
            new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)),
            name
        );
    } finally {
        await file.close();
    }
}
type VerifiedAsset = Awaited<ReturnType<typeof verifyManifestAssets>>[number];
type ExportAsset = {
    target: { format: string; platform: string; arch: string };
    name: string;
    sha256: string;
    legalFiles: VerifiedAsset['legalFiles'];
};
export function assertExportIdentity(
    value: unknown,
    asset: ExportAsset,
    revision: string
): asserts value is Record<string, unknown> & { files: unknown[] } {
    if (
        !exact(value, ['version', 'head', 'format', 'platform', 'arch', 'artifact', 'files']) ||
        value.version !== 1 ||
        value.head !== revision ||
        value.format !== asset.target.format ||
        value.platform !== asset.target.platform ||
        value.arch !== asset.target.arch ||
        !exact(value.artifact, ['name', 'sha256']) ||
        value.artifact.name !== asset.name ||
        value.artifact.sha256 !== asset.sha256 ||
        !Array.isArray(value.files)
    ) {
        fail('export identity mismatch');
    }
}
export function validateFiles(value: unknown[], asset: ExportAsset, budget: { total: number }) {
    if (asset.legalFiles === undefined) {
        fail('strict legal verification required');
    }
    const expected = new Map(asset.legalFiles);
    const seen = new Set<string>();
    const files = [];
    for (const file of value) {
        if (
            !exact(file, ['path', 'sha256', 'data']) ||
            typeof file.path !== 'string' ||
            typeof file.sha256 !== 'string' ||
            typeof file.data !== 'string' ||
            !canonicalPath(file.path) ||
            seen.has(file.path.normalize('NFC').toLowerCase()) ||
            expected.get(file.path) !== file.sha256
        ) {
            fail('invalid legal file identity');
        }
        seen.add(file.path.normalize('NFC').toLowerCase());
        expected.delete(file.path);
        if (file.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) {
            fail('invalid legal base64');
        }
        const bytes = Buffer.from(file.data, 'base64');
        budget.total += bytes.length;
        if (
            bytes.length > MAX_FILE_BYTES ||
            budget.total > MAX_TOTAL_BYTES ||
            bytes.toString('base64') !== file.data ||
            digest(bytes) !== file.sha256
        ) {
            fail('invalid legal bytes');
        }
        files.push({ path: file.path, sha256: file.sha256, data: file.data });
    }
    if (expected.size > 0) {
        fail('missing legal file');
    }
    files.sort((a, b) => {
        if (a.path < b.path) {
            return -1;
        }
        if (a.path > b.path) {
            return 1;
        }
        return 0;
    });
    return files;
}
function packageBlock(files: ReturnType<typeof validateFiles>, asset: VerifiedAsset) {
    return {
        format: asset.target.format,
        platform: asset.target.platform,
        arch: asset.target.arch,
        artifact: { name: asset.name, sha256: asset.sha256 },
        files,
    };
}
function serializeBundle(packages: ReturnType<typeof packageBlock>[], version: string, revision: string): string {
    const bundle = { version: 1, releaseVersion: version, sourceRevision: revision, packages };
    const serializedBundle = JSON.stringify(bundle);
    const identity = {
        version: 1,
        releaseVersion: version,
        sourceRevision: revision,
        formats: packages.map((item) => item.format),
        bundleSha256: digest(serializedBundle),
    };
    return `{"bundle":${serializedBundle},"identity":${JSON.stringify(identity)}}\n`;
}

export function validateCombinedLegalBundle(
    bytes: Buffer,
    assets: VerifiedAsset[],
    version: string,
    revision: string
): string {
    const wholeDigest = digest(bytes);
    // The canonical whole-file comparison below rejects duplicate keys and alternate encodings.
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
        !exact(value, ['bundle', 'identity']) ||
        !exact(value.bundle, ['version', 'releaseVersion', 'sourceRevision', 'packages']) ||
        !Array.isArray(value.bundle.packages)
    ) {
        fail('invalid combined legal bundle wrapper');
    }
    const bundlePackages: unknown[] = value.bundle.packages;
    const sorted = [...assets].sort((a, b) => a.target.format.localeCompare(b.target.format, 'en'));
    if (value.bundle.packages.length !== sorted.length) {
        fail('combined legal bundle package set mismatch');
    }
    const budget = { total: 0 };
    const packages = sorted.map((asset, index) => {
        const item: unknown = bundlePackages[index];
        if (
            !exact(item, ['format', 'platform', 'arch', 'artifact', 'files']) ||
            item.format !== asset.target.format ||
            item.platform !== asset.target.platform ||
            item.arch !== asset.target.arch ||
            !exact(item.artifact, ['name', 'sha256']) ||
            item.artifact.name !== asset.name ||
            item.artifact.sha256 !== asset.sha256 ||
            !Array.isArray(item.files)
        ) {
            fail('combined legal bundle package identity mismatch');
        }
        return packageBlock(validateFiles(item.files, asset, budget), asset);
    });
    if (digest(serializeBundle(packages, version, revision)) !== wholeDigest) {
        fail('combined legal bundle wrapper identity or canonical bytes mismatch');
    }
    return wholeDigest;
}

async function main(args: readonly string[]): Promise<void> {
    const [candidate, version, revision, exports, output, ...formats] = args;
    if (!candidate || !version || !revision || !exports || !output || formats.length === 0) {
        fail(
            'Usage: node scripts/assembleDesktopLegalNotices.ts <candidate-directory> <X.Y.Z> <40-hex-sha> <export-directory> <output-file> <format>...'
        );
    }
    const assets = await verifyManifestAssets(candidate, version, revision, { strict: true, formats });
    if (!(await lstat(exports)).isDirectory()) {
        fail('expected export directory');
    }
    await checkCandidateFiles(
        exports,
        assets.map((asset) => `legal-${asset.target.format}-${asset.sha256}.json`)
    );
    const budget = { total: 0 };
    const packages = [];
    for (const asset of assets.sort((a, b) => a.target.format.localeCompare(b.target.format, 'en'))) {
        const value = await readExport(exports, `legal-${asset.target.format}-${asset.sha256}.json`);
        assertExportIdentity(value, asset, revision);
        packages.push(packageBlock(validateFiles(value.files, asset, budget), asset));
    }
    const stage = await mkdtemp(join(dirname(output), '.legal-notices-'));
    try {
        const temporary = join(stage, 'bundle.json');
        await writeFile(temporary, serializeBundle(packages, version, revision), {
            mode: 0o600,
            flag: 'wx',
        });
        await link(temporary, join(dirname(output), basename(output)));
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}
if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
