import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';

import { parseJsonWithUniqueKeys } from './strictJson.ts';

type JsonRecord = Record<string, unknown>;
const DESKTOP_APP_ROOT = 'Sourdaw.app';
export type ReleaseProofDmgMount = <Result>(archive: string, inspect: (volumeRoot: string) => Result) => Result;
function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function sameTreeEntry(left: BigIntStats, right: BigIntStats): boolean {
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.mode === right.mode &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    );
}
export type DesktopTreeEntry =
    | { path: string; kind: 'directory' }
    | { path: string; kind: 'link'; target: string }
    | { path: string; kind: 'file'; mode: number; size: number; sha256: string };

export function readDesktopAppTree(
    appRoot: string,
    hashFile: (path: string) => string | undefined,
    limits: { entries: number; pathDepth: number }
): DesktopTreeEntry[] {
    const entries: DesktopTreeEntry[] = [];
    const root = realpathSync(appRoot);
    function visit(directory: string, prefix: string): void {
        for (const name of readdirSync(directory).sort()) {
            const path = prefix === '' ? name : `${prefix}/${name}`;
            if (path.split('/').length > limits.pathDepth) {
                throw new Error('desktop tree exceeds the path depth limit');
            }
            if (entries.length >= limits.entries) {
                throw new Error('desktop tree exceeds the entry count limit');
            }
            const absolute = join(directory, name);
            const before = lstatSync(absolute, { bigint: true });
            if (before.isDirectory()) {
                entries.push({ path, kind: 'directory' });
                visit(absolute, path);
            } else if (before.isSymbolicLink()) {
                const target = readlinkSync(absolute);
                if (isAbsolute(target)) {
                    throw new Error(`desktop tree contains an escaping link: ${path}`);
                }
                const resolved = realpathSync(absolute);
                if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
                    throw new Error(`desktop tree contains an escaping link: ${path}`);
                }
                entries.push({ path, kind: 'link', target });
            } else if (before.isFile()) {
                const sha256 = hashFile(absolute);
                if (sha256 === undefined) {
                    throw new Error(`desktop tree contains an unsafe file: ${path}`);
                }
                entries.push({
                    path,
                    kind: 'file',
                    mode: Number(before.mode & 0o111n),
                    size: Number(before.size),
                    sha256,
                });
            } else {
                throw new Error(`desktop tree contains an unsupported entry: ${path}`);
            }
            const after = lstatSync(absolute, { bigint: true });
            if (!sameTreeEntry(before, after)) {
                throw new Error(`desktop tree changed during inspection: ${path}`);
            }
        }
    }
    visit(root, '');
    return entries.sort((left, right) => {
        if (left.path === right.path) {
            return 0;
        }
        return left.path < right.path ? -1 : 1;
    });
}

function nativePlist(bytes: Buffer): JsonRecord {
    const json = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: bytes });
    const value = parseJsonWithUniqueKeys(json.toString('utf8'), 'native disk plist');
    if (!isRecord(value)) {
        throw new Error('native disk plist must be an object');
    }
    return value;
}

function directMountedVolume(devices: JsonRecord[], device: string): { volume: string; partition: string } {
    const mounted = devices.filter((entity) => typeof entity['mount-point'] === 'string');
    const volume = mounted[0]?.['mount-point'];
    const partition = mounted[0]?.['dev-entry'];
    if (
        mounted.length !== 1 ||
        typeof volume !== 'string' ||
        typeof partition !== 'string' ||
        !new RegExp(`^${device}s[0-9]+$`, 'u').test(partition) ||
        dirname(volume) !== '/Volumes' ||
        !lstatSync(volume).isDirectory() ||
        realpathSync(volume) !== volume
    ) {
        throw new Error('DMG must attach exactly one direct native volume');
    }
    return { volume, partition };
}

export class DesktopDmgCleanupError extends Error {}

function attachedImage(archive: string): JsonRecord | undefined {
    const inventory = nativePlist(execFileSync('/usr/bin/hdiutil', ['info', '-plist']));
    if (!Array.isArray(inventory.images)) {
        throw new TypeError('native DMG inventory has no image list');
    }
    const matches = inventory.images.filter(
        (image) =>
            isRecord(image) && typeof image['image-path'] === 'string' && resolve(image['image-path']) === archive
    );
    if (matches.length > 1) {
        throw new Error('native DMG inventory has duplicate snapshot associations');
    }
    const image: unknown = matches[0];
    return isRecord(image) ? image : undefined;
}

function attachmentDevices(image: JsonRecord): JsonRecord[] {
    if (!Array.isArray(image['system-entities'])) {
        throw new TypeError('DMG attachment did not report its owned devices');
    }
    return image['system-entities'].filter(isRecord);
}

function backingDevice(devices: JsonRecord[]): JsonRecord {
    const whole = devices.filter(
        (entity) => typeof entity['dev-entry'] === 'string' && /^\/dev\/disk[0-9]+$/u.test(entity['dev-entry'])
    );
    const backing = whole.filter((entity) => entity['content-hint'] === 'GUID_partition_scheme');
    let owned = backing[0];
    if (backing.length !== 1) {
        owned = whole.length === 1 ? whole[0] : undefined;
    }
    if (owned === undefined) {
        throw new Error('DMG has no uniquely associated backing device');
    }
    return owned;
}

function detachSnapshot(archive: string): void {
    try {
        const image = attachedImage(archive);
        if (image === undefined) {
            return;
        }
        const owned = backingDevice(attachmentDevices(image));
        const device = owned['dev-entry'];
        if (typeof device !== 'string') {
            throw new TypeError('DMG backing device is missing');
        }
        execFileSync('/usr/bin/hdiutil', ['detach', device], { timeout: 120_000, stdio: 'pipe' });
        if (attachedImage(archive) !== undefined) {
            throw new Error('DMG snapshot remains attached after detach');
        }
    } catch (error) {
        throw new DesktopDmgCleanupError(`DMG cleanup failed; preserve snapshot ${archive}`, { cause: error });
    }
}

export function mountDesktopDmg<Result>(archive: string, inspect: (volumeRoot: string) => Result): Result {
    if (process.platform !== 'darwin') {
        throw new Error('DMG proof requires a native macOS read-only mount');
    }
    const snapshot = realpathSync(archive);
    if (attachedImage(snapshot) !== undefined) {
        throw new Error('DMG snapshot was already attached before verification');
    }
    execFileSync('/usr/bin/hdiutil', ['verify', snapshot], { timeout: 120_000, stdio: 'pipe' });
    try {
        execFileSync('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-plist', snapshot], {
            timeout: 120_000,
            maxBuffer: 1024 * 1024,
        });
        const image = attachedImage(snapshot);
        if (image === undefined) {
            throw new Error('DMG attachment has no exact snapshot association');
        }
        const devices = attachmentDevices(image);
        const owned = backingDevice(devices);
        const device = owned['dev-entry'];
        if (typeof device !== 'string' || owned['content-hint'] !== 'GUID_partition_scheme') {
            throw new Error('DMG requires the pinned GUID partition layout');
        }
        const whole = devices.filter(
            (entity) => typeof entity['dev-entry'] === 'string' && /^\/dev\/disk[0-9]+$/u.test(entity['dev-entry'])
        );
        if (whole.length !== 1) {
            throw new Error('DMG must contain one HFS+ backing device');
        }
        const { volume, partition } = directMountedVolume(devices, device);
        const info = nativePlist(execFileSync('/usr/sbin/diskutil', ['info', '-plist', volume]));
        if (info.DeviceNode !== partition || info.MountPoint !== volume || info.WritableVolume !== false) {
            throw new Error('DMG mounted volume identity or read-only state does not match its attachment');
        }
        if (info.FilesystemType !== 'hfs') {
            throw new Error('DMG filesystem must match the pinned HFS+ format');
        }
        const identity = lstatSync(volume, { bigint: true });
        const result = inspect(volume);
        if (!sameTreeEntry(identity, lstatSync(volume, { bigint: true }))) {
            throw new Error('DMG mounted root changed during inspection');
        }
        return result;
    } finally {
        detachSnapshot(snapshot);
    }
}

export function readDesktopDmgTree(
    archive: string,
    mount: ReleaseProofDmgMount,
    inspectTree: (root: string) => DesktopTreeEntry[],
    hashArchive: (path: string) => string,
    fileByteLimit: number
): DesktopTreeEntry[] {
    const before = hashArchive(archive);
    const tree = mount(archive, (volumeRoot) => {
        for (const name of readdirSync(volumeRoot)) {
            const path = join(volumeRoot, name);
            const stat = lstatSync(path);
            if (name === DESKTOP_APP_ROOT && stat.isDirectory()) {
                continue;
            }
            if (name === 'Applications' && stat.isSymbolicLink() && readlinkSync(path) === '/Applications') {
                continue;
            }
            // Pinned dmg-builder 26.18.1 / dmgbuild 1.6.7 presentation files are outside the app tree.
            if (
                ['.background.tiff', '.VolumeIcon.icns', '.DS_Store'].includes(name) &&
                stat.isFile() &&
                stat.nlink === 1 &&
                (stat.mode & 0o111) === 0 &&
                stat.size <= fileByteLimit
            ) {
                continue;
            }
            throw new Error(`DMG has an unexpected volume root: ${name}`);
        }
        const app = join(volumeRoot, DESKTOP_APP_ROOT);
        if (!lstatSync(app).isDirectory()) {
            throw new Error('DMG must contain a direct Sourdaw.app directory');
        }
        return inspectTree(app);
    });
    if (hashArchive(archive) !== before) {
        throw new Error('DMG container changed during inspection');
    }
    return tree;
}

export function snapshotDesktopPair(
    directory: string,
    destination: string,
    expectedZip: string,
    hashFile: (root: string, path: string) => string | undefined
): { artifactName: string; desktopArtifactOut: string; dmgName: string; dmgOut: string } {
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) {
        throw new Error('desktop build produced no release directory');
    }
    const entries = readdirSync(directory);
    const zips = entries.filter((name) => extname(name).toLowerCase() === '.zip');
    if (zips.length !== 1) {
        throw new Error('desktop build must produce exactly one new ZIP artifact');
    }
    if (zips[0] !== expectedZip) {
        throw new Error('desktop build produced a ZIP with the wrong macOS arm64 identity');
    }
    const dmgName = expectedZip.replace('-arm64-mac.zip', '-arm64.dmg');
    const dmgs = entries.filter((name) => extname(name).toLowerCase() === '.dmg');
    if (dmgs.length !== 1 || dmgs[0] !== dmgName) {
        throw new Error('desktop build must produce exactly the canonical DMG paired with its ZIP');
    }
    for (const name of [expectedZip, dmgName]) {
        const source = join(directory, name);
        const target = join(destination, name);
        const digest = hashFile(directory, source);
        if (digest === undefined) {
            throw new Error('desktop pair build output must be a regular no-follow file');
        }
        cpSync(source, target, { dereference: false });
        if (hashFile(destination, target) !== digest) {
            throw new Error('desktop pair build output changed during snapshot');
        }
    }
    return {
        artifactName: expectedZip,
        desktopArtifactOut: join(destination, expectedZip),
        dmgName,
        dmgOut: join(destination, dmgName),
    };
}

export function assertDesktopPairTree(
    zipTree: DesktopTreeEntry[],
    dmgTree: DesktopTreeEntry[],
    ...stored: [] | [unknown]
): void {
    if (
        JSON.stringify(zipTree) !== JSON.stringify(dmgTree) ||
        (stored.length === 1 && JSON.stringify(stored[0]) !== JSON.stringify(zipTree))
    ) {
        throw new Error('DMG and ZIP app tree or stored pair identity does not match');
    }
}
