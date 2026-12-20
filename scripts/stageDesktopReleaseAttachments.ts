import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { MAX_EXPORT_BYTES, validateCombinedLegalBundle } from './assembleDesktopLegalNotices.ts';
import {
    MAX_JSON_BYTES,
    checkReleaseAssetLimit,
    hashChunks,
    openRegularFile,
    readFileChunks,
} from './desktopReleaseFile.ts';
import { formatSemanticVersion, parseSemanticVersion } from './releaseVersion.ts';
import { parseJsonWithUniqueKeys } from './strictJson.ts';
import { verifyManifestAssets } from './verifyDesktopReleaseAssets.ts';

import type { BigIntStats } from 'node:fs';

// Matches the producer's JSON limit for release-proof contents and corresponding-source records.
const PROOF_JSON_BYTES = 8 * 1024 * 1024;
// Four maximum producer exports plus room for the combined wrapper.
const MAX_BUNDLE_BYTES = 4 * MAX_EXPORT_BYTES + 1024 * 1024;
const CHECKSUM_NAME = 'SHA256SUMS';
const PACKAGE_MANIFEST = 'desktop-release-assets.json';
const RELEASE_PROOF = 'release-proof.json';
const CONTENTS_MANIFEST = 'desktop/desktop-contents-manifest.json';
const SOURCE_MANIFEST = 'source/source-manifest.json';
const CORRESPONDING_PROOF = 'corresponding-source-proof.json';
const SOURCE_REVISION = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const ATTACHMENT_ROOT = {
    package: 'packageRoot',
    source: 'proofRoot',
    legal: 'legalRoot',
    'legal-bundle': 'legalRoot',
    evidence: 'proofRoot',
    'corresponding-source': 'correspondingSourceRoot',
} as const;

type Kind = keyof typeof ATTACHMENT_ROOT;
type Selected = { kind: Kind; root: string; path: string; name: string; stat: BigIntStats };
type Json = Record<string, unknown>;
type ReleaseIdentity = { version: string; revision: string };
type Claimed = Selected & { sha256: string };
type PackageClaim = { size: number; sha256: string; format: string };

function fail(message: string): never {
    throw new Error(message);
}

function record(value: unknown, label: string): Json {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`${label}: expected an object`);
    }
    return value as Json;
}

function safeName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length <= 255 &&
        !/[^A-Za-z0-9_. -]/u.test(value) &&
        /^[A-Za-z0-9_](?:[A-Za-z0-9_. -]*[A-Za-z0-9_-])?$/u.test(value) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?: *\.|$)/iu.test(value)
    );
}

function sha256(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length !== 64 || !SHA256.test(value)) {
        fail(`${label}: expected a lowercase SHA-256 digest`);
    }
    return value;
}

function exactRevision(value: unknown): value is string {
    return typeof value === 'string' && value.length === 40 && SOURCE_REVISION.test(value);
}

function assertIdentity(value: Json, schema: number, revision: string, label: string): void {
    if (value.schemaVersion !== schema) {
        fail(`${label}: expected schemaVersion ${schema}`);
    }
    if (value.sourceRevision !== revision) {
        fail(`${label}: source revision does not match the expected revision`);
    }
}

async function regularInput(root: string, path: string): Promise<BigIntStats> {
    if (!(await lstat(root)).isDirectory() || (await realpath(root)) !== root) {
        fail(`${root}: expected a regular input directory without symlinks`);
    }
    const components = path.split('/');
    let current = root;
    for (const directory of components.slice(0, -1)) {
        current = join(current, directory);
        if (!(await lstat(current)).isDirectory()) {
            fail(`${path}: expected a regular input directory`);
        }
    }
    const stat = await lstat(join(root, path), { bigint: true });
    if (!stat.isFile()) {
        fail(`${path}: expected a regular input file`);
    }
    return stat;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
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

async function* inputChunks(root: string, path: string, stat: BigIntStats): AsyncGenerator<Buffer> {
    const { file, metadata } = await openRegularFile(join(root, path), path);
    try {
        if (!sameFile(stat, metadata) || !sameFile(stat, await regularInput(root, path))) {
            fail(`${path}: input changed`);
        }
        const expected = Number(stat.size);
        let size = 0;
        // Read at most one extra byte to detect growth before the extra data reaches the copy.
        for await (const chunk of readFileChunks(file, path, expected)) {
            size += chunk.length;
            if (size > expected) {
                fail(`${path}: input changed`);
            }
            yield chunk;
        }
        if (
            size !== expected ||
            !sameFile(stat, await file.stat({ bigint: true })) ||
            !sameFile(stat, await regularInput(root, path))
        ) {
            fail(`${path}: input changed`);
        }
    } finally {
        await file.close();
    }
}

async function readJson(root: string, path: string, limit = MAX_JSON_BYTES, digest?: string): Promise<Json> {
    const stat = await regularInput(root, path);
    if (stat.size > limit) {
        fail(`${path}: exceeds ${limit} bytes`);
    }
    const chunks = [];
    for await (const chunk of inputChunks(root, path, stat)) {
        chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (digest !== undefined && createHash('sha256').update(bytes).digest('hex') !== digest) {
        fail(`${path}: SHA-256 does not match the proof`);
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return record(parseJsonWithUniqueKeys(decoded, path), path);
}

function inputRoot(selection: Json, field: string, directory: string): string {
    const configuredRoot = selection[field];
    if (typeof configuredRoot !== 'string' || configuredRoot.trim() === '' || configuredRoot.includes('\0')) {
        fail(`attachment selection requires ${field}`);
    }
    return resolve(directory, configuredRoot);
}

async function preflight(selection: Json, directory: string, checksums: boolean): Promise<Selected[]> {
    if (selection.schemaVersion !== 1 || !Array.isArray(selection.attachments) || selection.attachments.length === 0) {
        fail('expected a nonempty schemaVersion 1 attachment selection');
    }
    const attachments: unknown[] = selection.attachments;
    const names = new Set<string>(checksums ? [CHECKSUM_NAME.toLowerCase()] : []);
    const selected = [];
    for (const value of attachments) {
        const { kind, name, path } = record(value, 'attachment selection');
        if (typeof kind !== 'string' || !isKind(kind)) {
            fail('attachment selection has an invalid kind');
        }
        if (!safeName(name)) {
            fail(`unsafe attachment name: ${JSON.stringify(name)}`);
        }
        if (names.has(name.toLowerCase())) {
            fail(`duplicate attachment name: ${JSON.stringify(name)}`);
        }
        names.add(name.toLowerCase());
        if (typeof path !== 'string' || !path.split('/').every(safeName)) {
            fail(`unsafe input path: ${JSON.stringify(path)}`);
        }
        const root = inputRoot(selection, ATTACHMENT_ROOT[kind], directory);
        const stat = await regularInput(root, path);
        checkReleaseAssetLimit(path, stat.size);
        if (stat.size === 0n) {
            fail(`${path}: attachment is empty`);
        }
        selected.push({ kind, root, path, name, stat });
    }
    return selected;
}

function isKind(value: string): value is Kind {
    return Object.hasOwn(ATTACHMENT_ROOT, value);
}

function macZipName(version: string): string {
    return `Sourdaw-${version}-arm64-mac.zip`;
}

function readPackageClaims(manifest: Json, { version, revision }: ReleaseIdentity): Map<string, PackageClaim> {
    assertIdentity(manifest, 1, revision, PACKAGE_MANIFEST);
    if (manifest.version !== version) {
        fail('desktop asset manifest version does not match the expected version');
    }
    // The package producer declares these four names in desktop-release-assets.json.
    const targets = [
        { format: 'dmg', platform: 'darwin', arch: 'arm64', name: `Sourdaw-${version}-arm64.dmg` },
        { format: 'zip', platform: 'darwin', arch: 'arm64', name: macZipName(version) },
        { format: 'nsis', platform: 'win32', arch: 'x64', name: `Sourdaw Setup ${version}.exe` },
        { format: 'appimage', platform: 'linux', arch: 'x64', name: `Sourdaw-${version}.AppImage` },
    ];
    if (!Array.isArray(manifest.assets) || manifest.assets.length !== targets.length) {
        fail('manifest must describe all four desktop formats');
    }
    const assets: unknown[] = manifest.assets;
    const formats = new Set<string>();
    const claims = new Map<string, PackageClaim>();
    for (const value of assets) {
        const asset = record(value, 'desktop asset');
        if (Object.keys(asset).length !== 6) {
            fail('manifest asset must contain format, platform, arch, name, size, and sha256');
        }
        const { format, platform, arch, name, size } = asset;
        const target = targets.find((entry) => entry.format === format);
        if (target === undefined) {
            fail('manifest has an unsupported desktop format');
        }
        if (formats.has(target.format)) {
            fail(`manifest repeats the ${target.format} format`);
        }
        if (platform !== target.platform || arch !== target.arch) {
            fail(`${target.format} asset must target ${target.platform}/${target.arch}`);
        }
        if (name !== target.name) {
            fail(`${target.format} asset name must be ${target.name}`);
        }
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
            fail(`${name}: manifest size must be a positive safe integer`);
        }
        checkReleaseAssetLimit(name, size);
        claims.set(name, { size, sha256: sha256(asset.sha256, name), format: target.format });
        formats.add(target.format);
    }
    return claims;
}

function packageClaim(claims: ReadonlyMap<string, PackageClaim>, { path, name, stat }: Selected): PackageClaim {
    const asset = claims.get(path);
    if (asset === undefined || path !== name) {
        fail(`${path}: expected one declared package with its original attachment name`);
    }
    if (stat.size !== BigInt(asset.size)) {
        fail(`${path}: size does not match the manifest`);
    }
    return asset;
}

function macSourceClaim(proof: Json, path: string, revision: string): string {
    const source = record(proof.source, 'release proof source');
    if (path === `source/sourdaw-${revision}.tar.gz` && path === source.archivePath) {
        return sha256(source.archiveSha256, path);
    }
    const desktop = record(proof.desktop, 'release proof desktop');
    if (/^desktop\/electron-[a-f0-9]{40}\.tar\.gz$/u.test(path) && path === desktop.electronSourcePath) {
        return sha256(desktop.electronSourceSha256, path);
    }
    if (/^desktop\/ffmpeg-[a-f0-9]{40}\.tar\.gz$/u.test(path) && path === desktop.ffmpegSourcePath) {
        return sha256(desktop.ffmpegSourceSha256, path);
    }
    return fail(`${path}: no matching release-proof source archive`);
}

function correspondingClaim(proof: Json, path: string, revision: string): string {
    assertIdentity(proof, 1, revision, CORRESPONDING_PROOF);
    if (proof.artifact !== 'electron-ffmpeg-corresponding-source') {
        fail(`${CORRESPONDING_PROOF}: wrong artifact identity`);
    }
    const match = /^source\/(sourdaw|electron|ffmpeg)-([a-f0-9]{40})\.tar\.gz$/u.exec(path);
    if (match === null || match[1] === undefined) {
        fail(`${path}: no matching corresponding-source archive`);
    }
    const name = match[1];
    const archive = record(record(proof.sources, 'corresponding-source sources')[name], path);
    const expected = name === 'sourdaw' ? revision : record(proof[name], name).revision;
    if (match[2] !== expected || archive.revision !== expected || archive.archivePath !== path) {
        fail(`${path}: no matching corresponding-source archive identity`);
    }
    return sha256(archive.archiveSha256, path);
}

async function contentsProof(root: string, proof: Json, identity: ReleaseIdentity) {
    const desktop = record(proof.desktop, 'release proof desktop');
    if (
        desktop.contentsManifestPath !== CONTENTS_MANIFEST ||
        desktop.artifactPath !== `desktop/${macZipName(identity.version)}` ||
        desktop.dmgPath !== `desktop/Sourdaw-${identity.version}-arm64.dmg`
    ) {
        fail(`${CONTENTS_MANIFEST}: desktop proof paths do not match the expected release`);
    }
    const digest = sha256(desktop.contentsManifestSha256, CONTENTS_MANIFEST);
    const contents = await readJson(root, CONTENTS_MANIFEST, PROOF_JSON_BYTES, digest);
    assertIdentity(contents, 2, identity.revision, CONTENTS_MANIFEST);
    if (
        contents.artifact !== 'desktop-contents' ||
        !Array.isArray(contents.appTree) ||
        contents.archiveSha256 !== sha256(desktop.artifactSha256, CONTENTS_MANIFEST) ||
        contents.dmgSha256 !== sha256(desktop.dmgSha256, CONTENTS_MANIFEST)
    ) {
        fail(`${CONTENTS_MANIFEST}: desktop archive identity does not match the proof`);
    }
    return { contents, digest };
}

async function sourceEvidence(root: string, proof: Json, revision: string): Promise<string> {
    const source = record(proof.source, 'release proof source');
    if (source.manifestPath !== SOURCE_MANIFEST || source.archivePath !== `source/sourdaw-${revision}.tar.gz`) {
        fail(`${SOURCE_MANIFEST}: source proof paths do not match the expected release`);
    }
    const digest = sha256(source.manifestSha256, SOURCE_MANIFEST);
    const manifest = await readJson(root, SOURCE_MANIFEST, MAX_JSON_BYTES, digest);
    assertIdentity(manifest, 2, revision, SOURCE_MANIFEST);
    if (
        manifest.artifact !== 'source' ||
        manifest.commitSha1 !== revision ||
        manifest.archiveSha256 !== sha256(source.archiveSha256, SOURCE_MANIFEST) ||
        manifest.commitObjectSha256 !== sha256(source.commitSha256, SOURCE_MANIFEST)
    ) {
        fail(`${SOURCE_MANIFEST}: source archive identity does not match the proof`);
    }
    return digest;
}

async function combinedBundleClaim(
    selected: Selected[],
    packageClaims: ReadonlyMap<string, PackageClaim> | undefined,
    identity: ReleaseIdentity
): Promise<string | undefined> {
    const bundles = selected.filter(({ kind }) => kind === 'legal-bundle');
    if (bundles.length === 0) {
        return undefined;
    }
    const selectedPackages = selected.filter(({ kind }) => kind === 'package');
    const bundle = bundles[0];
    const firstPackage = selectedPackages[0];
    if (bundles.length !== 1 || bundle === undefined || firstPackage === undefined || packageClaims === undefined) {
        fail('one combined legal bundle requires selected packages');
    }
    if (bundle.stat.size > BigInt(MAX_BUNDLE_BYTES)) {
        fail(`${bundle.path}: combined legal bundle too large`);
    }
    const formats = selectedPackages.map((item) => packageClaim(packageClaims, item).format);
    const assets = await verifyManifestAssets(firstPackage.root, identity.version, identity.revision, {
        strict: true,
        formats,
    });
    for (const asset of assets) {
        const claim = packageClaims.get(asset.name);
        if (claim === undefined || claim.size !== asset.size || claim.sha256 !== asset.sha256) {
            fail(`${asset.name}: strictly verified package differs from selected claim`);
        }
    }
    const chunks: Buffer[] = [];
    for await (const chunk of inputChunks(bundle.root, bundle.path, bundle.stat)) {
        chunks.push(chunk);
    }
    return validateCombinedLegalBundle(Buffer.concat(chunks), assets, identity.version, identity.revision);
}

async function claims(
    selected: Selected[],
    selection: Json,
    directory: string,
    identity: ReleaseIdentity
): Promise<Claimed[]> {
    const packages = selected.find(({ kind }) => kind === 'package');
    let packageClaims: ReadonlyMap<string, PackageClaim> | undefined;
    if (packages !== undefined) {
        packageClaims = readPackageClaims(await readJson(packages.root, PACKAGE_MANIFEST), identity);
    }

    const bundleDigest = await combinedBundleClaim(selected, packageClaims, identity);

    const corresponding = selected.find(({ kind }) => kind === 'corresponding-source');
    let correspondingProof: Json | undefined;
    if (corresponding !== undefined) {
        correspondingProof = await readJson(corresponding.root, CORRESPONDING_PROOF, PROOF_JSON_BYTES);
    }

    const selectedMac = selected.some(
        ({ kind, path }) =>
            kind === 'package' &&
            (path === macZipName(identity.version) || path === `Sourdaw-${identity.version}-arm64.dmg`)
    );
    const needsProof =
        selectedMac || selected.some(({ kind }) => kind === 'source' || kind === 'legal' || kind === 'evidence');
    let proof: Json | undefined;
    let desktop: Awaited<ReturnType<typeof contentsProof>> | undefined;
    if (needsProof) {
        const root = inputRoot(selection, 'proofRoot', directory);
        proof = await readJson(root, RELEASE_PROOF);
        assertIdentity(proof, 2, identity.revision, RELEASE_PROOF);
        const needsContents =
            selectedMac ||
            selected.some(({ kind, path }) => kind === 'legal' || (kind === 'evidence' && path === CONTENTS_MANIFEST));
        if (needsContents) {
            desktop = await contentsProof(root, proof, identity);
        }
    }

    if (packageClaims !== undefined && desktop !== undefined) {
        for (const item of selected) {
            if (item.kind !== 'package') {
                continue;
            }
            const packageIdentity = packageClaim(packageClaims, item);
            if (
                (packageIdentity.format === 'zip' && packageIdentity.sha256 !== desktop.contents.archiveSha256) ||
                (packageIdentity.format === 'dmg' && packageIdentity.sha256 !== desktop.contents.dmgSha256)
            ) {
                fail(`${item.path}: package manifest does not match the desktop pair proof`);
            }
        }
    }

    function claim(item: Selected): string | Promise<string> {
        const { kind, path } = item;
        if (kind === 'legal-bundle' && bundleDigest !== undefined) {
            return bundleDigest;
        }
        if (kind === 'package' && packageClaims !== undefined) {
            return packageClaim(packageClaims, item).sha256;
        }
        if (kind === 'corresponding-source' && correspondingProof !== undefined) {
            return correspondingClaim(correspondingProof, path, identity.revision);
        }
        if (kind === 'source' && proof !== undefined) {
            return macSourceClaim(proof, path, identity.revision);
        }
        if (kind === 'evidence' && path === SOURCE_MANIFEST && proof !== undefined) {
            return sourceEvidence(item.root, proof, identity.revision);
        }
        if (kind === 'evidence' && path === CONTENTS_MANIFEST && desktop !== undefined) {
            return desktop.digest;
        }
        if (kind === 'legal' && path.startsWith('legal/') && desktop !== undefined) {
            const files = record(desktop.contents.files, CONTENTS_MANIFEST);
            if (!Object.hasOwn(files, path)) {
                fail(`${path}: no matching desktop contents legal entry`);
            }
            return sha256(files[path], path);
        }
        return fail(`${path}: no matching release-proof attachment claim`);
    }

    const claimed = [];
    for (const item of selected) {
        claimed.push({ ...item, sha256: await claim(item) });
    }
    return claimed;
}

function verifyStage(stage: string, plan: string, admitted: { name: string; size: number; sha256: string }[]) {
    const verifier = fileURLToPath(new URL('./verifyDesktopReleaseAttachments.ts', import.meta.url));
    const child = spawnSync(process.execPath, [verifier, stage, plan], {
        encoding: 'utf8',
        env: { SystemRoot: process.env.SystemRoot },
    });
    if (child.error !== undefined) {
        throw child.error;
    }
    if (child.status !== 0) {
        fail(child.stderr.trim() || `attachment verifier exited with ${String(child.signal ?? child.status)}`);
    }
    const report = record(
        parseJsonWithUniqueKeys(child.stdout, 'attachment verifier report'),
        'attachment verifier report'
    );
    if (
        report.schemaVersion !== 1 ||
        !Array.isArray(report.attachments) ||
        report.attachments.length !== admitted.length
    ) {
        fail('invalid attachment verifier report');
    }
    const attachments: unknown[] = report.attachments;
    for (const [index, input] of admitted.entries()) {
        const item = record(attachments[index], input.name);
        if (item.name !== input.name || item.size !== input.size || item.sha256 !== input.sha256) {
            fail(`${input.name}: staged attachment differs from admitted input`);
        }
    }
    return { schemaVersion: 1, stagingPath: stage, attachments: admitted };
}

function attachmentNames(selected: Selected[], checksums: boolean): string[] {
    const names = selected.map(({ name }) => name);
    if (checksums) {
        names.push(CHECKSUM_NAME);
    }
    return names;
}

async function main(args: string[]) {
    const usage =
        'Usage: node scripts/stageDesktopReleaseAttachments.ts <selection.json> <stage-parent> <X.Y.Z> <40-hex-sha> [--checksums]';
    if (args.length === 1 && args[0] === '--help') {
        console.log(usage);
        console.log('Selection schemaVersion 1: attachments [{ kind, path, name }] and roots for selected inputs.');
        console.log(
            'Kinds and roots: package (packageRoot), source/evidence (proofRoot), legal (legalRoot and proofRoot), legal-bundle (legalRoot), corresponding-source (correspondingSourceRoot).'
        );
        console.log('Roots resolve from selection.json. Attachment paths are relative; legal paths start with legal/.');
        console.log(
            'Mac DMG or ZIP selections also require proofRoot containing the matching release proof and pair contents manifest.'
        );
        console.log(
            'For legal-bundle, packageRoot must contain strict candidate files; keep the bundle in a separate legalRoot.'
        );
        return;
    }
    const [selectionPath, stageParent, version, revision, ...extra] = args;
    if (
        selectionPath === undefined ||
        stageParent === undefined ||
        version === undefined ||
        revision === undefined ||
        (extra.length > 0 && (extra.length !== 1 || extra[0] !== '--checksums'))
    ) {
        fail(usage);
    }
    if (formatSemanticVersion(parseSemanticVersion(version, 'Expected version')) !== version) {
        fail('Expected version must be a plain X.Y.Z version with representable components');
    }
    if (!exactRevision(revision)) {
        fail('Expected revision must be a full lowercase Git SHA');
    }
    const directory = await realpath(dirname(resolve(selectionPath)));
    const selection = await readJson(directory, basename(selectionPath));
    const checksums = extra.length === 1;
    const selected = await preflight(selection, directory, checksums);
    const plan = JSON.stringify({ schemaVersion: 1, attachments: attachmentNames(selected, checksums) });
    if (Buffer.byteLength(plan) > MAX_JSON_BYTES) {
        fail(`attachment plan exceeds ${MAX_JSON_BYTES} bytes`);
    }
    const expected = await claims(selected, selection, directory, { version, revision });
    const admitted = [];
    for (const { root, path, name, stat, sha256 } of expected) {
        const data = await hashChunks(inputChunks(root, path, stat));
        if (data.sha256 !== sha256) {
            fail(`${path}: SHA-256 does not match the manifest or proof`);
        }
        admitted.push({ name, ...data });
    }

    let checksumBytes: Buffer | undefined;
    if (checksums) {
        checksumBytes = Buffer.from(admitted.map(({ name, sha256 }) => `${sha256} *${name}\n`).join(''));
        admitted.push({
            name: CHECKSUM_NAME,
            size: checksumBytes.length,
            sha256: createHash('sha256').update(checksumBytes).digest('hex'),
        });
    }

    if (!(await lstat(stageParent)).isDirectory()) {
        fail('staging parent must be a regular directory');
    }
    const work = await mkdtemp(join(await realpath(stageParent), 'desktop-release-'));
    try {
        const stage = join(work, 'attachments');
        await mkdir(stage, { mode: 0o700 });
        for (const { root, path, name, stat } of selected) {
            await pipeline(
                inputChunks(root, path, stat),
                createWriteStream(join(stage, name), { flags: 'wx', mode: 0o600 })
            );
        }
        if (checksumBytes !== undefined) {
            await writeFile(join(stage, CHECKSUM_NAME), checksumBytes, { flag: 'wx', mode: 0o600 });
        }
        const planPath = join(work, 'attachment-plan.json');
        await writeFile(planPath, plan, { flag: 'wx', mode: 0o600 });
        const report = verifyStage(stage, planPath, admitted);
        await rm(planPath);
        console.log(JSON.stringify(report));
    } catch (error) {
        await rm(work, { recursive: true, force: true });
        throw error;
    }
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
