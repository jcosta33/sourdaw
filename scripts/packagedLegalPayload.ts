import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
    ELECTRON_RUNTIME_CONTRACT,
    MACOS_ELECTRON_FFMPEG_PATH,
    type ElectronReleaseTarget,
    type ElectronRuntimeContract,
} from './electronRuntimeContract.ts';
import { ELECTRON_LEGAL_FILES } from './flipElectronFuses.ts';

type PackagedRuntimeProvenance = { electronRevision: string; ffmpegRevision: string; files: ProvenanceFile[] };

const PACKAGED_FFMPEG_PATHS = {
    darwin: MACOS_ELECTRON_FFMPEG_PATH,
    win32: 'ffmpeg.dll',
    linux: 'libffmpeg.so',
} as const;

export async function sha256(path: string): Promise<string> {
    const hash = createHash('sha256');
    const bytes: AsyncIterable<unknown> = createReadStream(path);
    for await (const chunk of bytes) {
        assert(Buffer.isBuffer(chunk));
        hash.update(chunk);
    }
    return hash.digest('hex');
}

export async function readPackagedRuntimeProvenance(
    binary: string,
    { platform, arch }: Pick<ElectronReleaseTarget, 'platform' | 'arch'>,
    contract: ElectronRuntimeContract = ELECTRON_RUNTIME_CONTRACT,
    sourceLegal: string = resolve('public/legal'),
    sourceSnapshot?: { path: string; sha256: string }[]
): Promise<PackagedRuntimeProvenance> {
    const target = contract.targets.find((entry) => entry.platform === platform && entry.arch === arch);
    assert(target !== undefined, `No packaged Electron runtime contract for ${platform}/${arch}`);
    const mac = platform === 'darwin';
    const root = await realpath(mac ? resolve(dirname(binary), '..', '..') : dirname(binary));
    const legal = mac ? 'Contents/Resources/legal' : 'resources/legal';
    const pinnedNotices = {
        [ELECTRON_LEGAL_FILES.LICENSE]: contract.licenseSha256,
        [ELECTRON_LEGAL_FILES['LICENSES.chromium.html']]: target.noticesSha256,
    };
    const publicNames = sourceSnapshot?.map((file) => file.path) ?? (await legalFileNames(sourceLegal));
    const expectedNames = [...publicNames, ...Object.keys(pinnedNotices)].sort();
    assert.deepEqual(
        await legalFileNames(join(root, legal)),
        expectedNames,
        'packaged legal files must match the source legal tree and Electron notices'
    );

    const inputs: { path: string; expected?: { sha256: string; origin: string } }[] = [
        {
            path: PACKAGED_FFMPEG_PATHS[platform],
            expected: { sha256: target.ffmpegSha256, origin: 'pinned Electron non-proprietary FFmpeg' },
        },
        ...Object.entries(pinnedNotices).map(([name, expected]) => ({
            path: `${legal}/${name}`,
            expected: { sha256: expected, origin: 'pinned Electron runtime' },
        })),
    ];
    for (const name of publicNames) {
        let digest: string;
        if (sourceSnapshot === undefined) {
            digest = await sha256(join(sourceLegal, name));
        } else {
            digest = sourceSnapshot.find((file) => file.path === name)!.sha256;
        }
        inputs.push({
            path: `${legal}/${name}`,
            expected: {
                sha256: digest,
                origin: 'source legal file',
            },
        });
    }
    const files = [];
    for (const { path, expected } of inputs) {
        const installed = await realpath(join(root, path));
        const address = relative(root, installed);
        assert(
            !isAbsolute(address) && address !== '..' && !address.startsWith(`..${sep}`),
            `${path} escaped the package`
        );
        const metadata = await stat(installed);
        assert(metadata.isFile() && metadata.size > 0, `${path}: expected a nonempty packaged file`);
        const digest = await sha256(installed);
        if (expected !== undefined) {
            assert.equal(digest, expected.sha256, `${path} does not match the ${expected.origin}`);
        }
        files.push({ path, sha256: digest });
    }
    return { electronRevision: contract.revision, ffmpegRevision: contract.ffmpeg.revision, files };
}

export type LegalPayloadFile = { path: string; sha256: string; data: string };
type ProvenanceFile = { path: string; sha256: string };

export function verifyPackageDigest(actual: string, expected: string): void {
    assert.match(expected, /^[0-9a-f]{64}$/u, 'expected package SHA256 must be lowercase hex');
    assert.equal(actual, expected, 'copied package SHA256 differs from the selected package');
}

export async function legalFileNames(root: string): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => {
        assert(entry.isDirectory() || entry.isFile(), `legal entry ${entry.name} must not be a link`);
        return entry.isFile();
    });
    return files.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
}

function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Buffer {
    return execFileSync('git', ['--no-replace-objects', ...args], { cwd, env, maxBuffer: 64 * 1024 * 1024 });
}

function assertSupportedAttributes(attrs: string[]): void {
    const allowed: Record<string, string[]> = {
        filter: ['unspecified', 'unset'],
        ident: ['unspecified', 'unset'],
        'working-tree-encoding': ['unspecified', 'unset'],
        eol: ['unspecified', 'unset'],
        text: ['unspecified', 'unset', 'auto'],
        crlf: ['unspecified', 'unset'],
    };
    for (let i = 1; i < attrs.length - 1; i += 3) {
        assert(allowed[attrs[i]!]?.includes(attrs[i + 1]!), 'unsupported source legal checkout transform');
    }
}

function isolatedGitEnvironment(config: string): NodeJS.ProcessEnv {
    return {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
    };
}

export async function verifySourceLegal(head: string, checkout = resolve('.')): Promise<ProvenanceFile[]> {
    checkout = await realpath(checkout);
    assert.match(head, /^[0-9a-f]{40}$/u, 'SOURDAW_PACKAGE_HEAD must be a full commit SHA');
    const temp = await mkdtemp(join(tmpdir(), 'legal-source-git-'));
    const snapshot: ProvenanceFile[] = [];
    try {
        const config = join(temp, 'empty.gitconfig');
        await writeFile(config, '', { mode: 0o600, flag: 'wx' });
        const env = isolatedGitEnvironment(config);
        assert.equal(
            git(['rev-parse', 'HEAD'], checkout, env).toString().trim(),
            head,
            'checkout differs from requested head'
        );
        const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], checkout, env)
            .toString()
            .trim();
        git(['init', '--bare', '--template=', join(temp, 'repo.git')], temp, env);
        const isolated = { ...env, GIT_DIR: join(temp, 'repo.git'), GIT_OBJECT_DIRECTORY: objects };
        assert.equal(
            git(['rev-parse', `${head}^{commit}`], temp, isolated)
                .toString()
                .trim(),
            head,
            'expected exact commit'
        );
        const records = git(['ls-tree', '-rz', '--full-tree', head, '--', 'public/legal'], temp, isolated)
            .toString()
            .split('\0')
            .filter(Boolean);
        const files = records.map((record) => {
            const match = /^(?:100644|100755) blob ([0-9a-f]{40})\tpublic\/legal\/(.+)$/u.exec(record);
            assert(match !== null, 'source legal tree must contain only regular files');
            return { oid: match[1]!, name: match[2]! };
        });
        assert(files.length > 0, 'committed source legal tree is empty');
        const root = join(checkout, 'public/legal');
        assert.deepEqual(
            await legalFileNames(root),
            files.map((file) => file.name).sort(),
            'source legal census differs from commit'
        );
        for (const { oid, name } of files) {
            const path = join(root, name);
            assert.equal(await realpath(path), path, `source legal path redirected: ${name}`);
            const committed = git(['cat-file', 'blob', oid], temp, isolated);
            const actual = await readFile(path);
            snapshot.push({ path: name, sha256: createHash('sha256').update(actual).digest('hex') });
            const attrs = git(
                [
                    '-c',
                    `core.attributesFile=${join(temp, 'no-attributes')}`,
                    'check-attr',
                    `--source=${head}`,
                    '-z',
                    'filter',
                    'ident',
                    'working-tree-encoding',
                    'eol',
                    'text',
                    'crlf',
                    '--',
                    `public/legal/${name}`,
                ],
                temp,
                isolated
            )
                .toString()
                .split('\0');
            assertSupportedAttributes(attrs);
            let expected = committed;
            if (process.platform === 'win32') {
                expected = git(
                    [
                        `--attr-source=${head}`,
                        '-c',
                        `core.attributesFile=${join(temp, 'no-attributes')}`,
                        '-c',
                        'core.autocrlf=true',
                        'cat-file',
                        '--filters',
                        `${head}:public/legal/${name}`,
                    ],
                    temp,
                    isolated
                );
            }
            assert(actual.equals(expected), `source legal bytes differ from commit: ${name}`);
        }
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
    return snapshot;
}

export async function verifyInstalledRoot(scratch: string, expectedRoot: string, actualRoot: string): Promise<void> {
    const privateRoot = await realpath(scratch);
    assert.equal(privateRoot, scratch, 'scratch root must be canonical');
    assert(expectedRoot.startsWith(`${privateRoot}${sep}`), 'installation must be inside private scratch');
    assert.equal(actualRoot, expectedRoot, 'installed root differs from invoked route');
    let path = privateRoot;
    for (const part of relative(privateRoot, expectedRoot).split(sep)) {
        path = join(path, part);
        assert(!(await lstat(path)).isSymbolicLink(), 'installed root must not be redirected');
    }
    assert.equal(await realpath(expectedRoot), expectedRoot, 'installed root must be canonical');
}

export async function captureLegalPayload(
    scratch: string,
    expectedRoot: string,
    actualRoot: string,
    legal: string,
    provenance: ProvenanceFile[]
): Promise<LegalPayloadFile[]> {
    await verifyInstalledRoot(scratch, expectedRoot, actualRoot);
    const legalRoot = join(expectedRoot, legal);
    assert.equal(await realpath(legalRoot), legalRoot, 'legal directory must not be redirected');
    const prefix = `${legal}/`;
    const expected = provenance.filter((file) => file.path.startsWith(prefix));
    assert.deepEqual(
        await legalFileNames(legalRoot),
        expected.map((file) => file.path.slice(prefix.length)).sort(),
        'legal payload census differs from provenance'
    );
    const files: LegalPayloadFile[] = [];
    for (const file of expected) {
        const installed = join(expectedRoot, file.path);
        assert.equal(await realpath(installed), installed, `legal path redirected: ${file.path}`);
        const bytes = await readFile(installed);
        const digest = createHash('sha256').update(bytes).digest('hex');
        assert.equal(digest, file.sha256, `legal payload digest changed: ${file.path}`);
        files.push({ path: file.path, sha256: digest, data: bytes.toString('base64') });
    }
    return files;
}

export async function publishLegalPayload(directory: string, name: string, payload: unknown): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(directory, '.legal-payload-'));
    try {
        const temporary = join(stage, 'payload.json');
        await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await link(temporary, join(directory, name));
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

export async function publishSelectedLegalPayload(
    directory: string,
    head: string,
    format: string,
    target: { platform: string; arch: string },
    artifact: { name: string; sha256: string },
    files: LegalPayloadFile[]
): Promise<void> {
    await publishLegalPayload(directory, `legal-${format}-${artifact.sha256}.json`, {
        version: 1,
        head,
        format,
        platform: target.platform,
        arch: target.arch,
        artifact,
        files,
    });
    console.log(`Private legal payload ready for ${artifact.name} (${artifact.sha256})`);
}
