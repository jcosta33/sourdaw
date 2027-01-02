import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Relative on purpose: electron resolves as Node ESM (`nodenext`) without the `#/*` alias.
import { AUDIO_EXTENSION_ROSTER } from '../../src/utils/audioFileExtensions.js';
import {
    EXTERNAL_AUDIO_EXTENSIONS,
    classifyExternalOpenPath,
    createExternalFileOpenCoordinator,
    extractExternalFilePathsFromArgv,
    validateExternalFilePath,
} from '../externalFileOpen.js';

import type { NativeMenuIntent } from '../applicationMenu.js';

type ElectronBuilderConfig = {
    readonly mac?: {
        readonly extendInfo?: {
            readonly CFBundleDocumentTypes?: ReadonlyArray<{
                readonly CFBundleTypeName?: string;
                readonly CFBundleTypeRole?: string;
                readonly LSHandlerRank?: string;
                readonly CFBundleTypeIconFile?: string;
                readonly CFBundleTypeExtensions?: readonly string[];
                readonly LSItemContentTypes?: readonly string[];
            }>;
            readonly UTExportedTypeDeclarations?: ReadonlyArray<{
                readonly UTTypeIdentifier?: string;
                readonly UTTypeIconFile?: string;
                readonly UTTypeConformsTo?: readonly string[];
                readonly UTTypeTagSpecification?: {
                    readonly 'public.filename-extension'?: readonly string[];
                };
            }>;
        };
    };
    readonly win?: {
        readonly fileAssociations?: ReadonlyArray<{
            readonly ext?: string;
            readonly name?: string;
            readonly description?: string;
            readonly icon?: string;
            readonly role?: string;
        }>;
    };
    readonly linux?: {
        readonly fileAssociations?: ReadonlyArray<{
            readonly ext?: string;
            readonly name?: string;
            readonly mimeType?: string;
        }>;
        readonly mimeTypes?: readonly string[];
    };
};

describe('externalFileOpen', () => {
    const tempDirs: string[] = [];

    const makeTempDir = (): string => {
        const dir = mkdtempSync(join(tmpdir(), 'sourdaw-ext-open-'));
        tempDirs.push(dir);
        return dir;
    };

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('classifyExternalOpenPath', () => {
        it('matches project, MIDI, and the full audio extension roster case-insensitively', () => {
            expect(EXTERNAL_AUDIO_EXTENSIONS).toEqual(AUDIO_EXTENSION_ROSTER);
            expect(classifyExternalOpenPath('/projects/demo.sourdaw')).toBe('project');
            expect(classifyExternalOpenPath('/projects/DEMO.SOURDAW')).toBe('project');
            expect(classifyExternalOpenPath('/midi/lead.mid')).toBe('midi');
            expect(classifyExternalOpenPath('/midi/lead.MIDI')).toBe('midi');

            for (const ext of AUDIO_EXTENSION_ROSTER) {
                expect(classifyExternalOpenPath(`/audio/take.${ext}`)).toBe('audio');
                expect(classifyExternalOpenPath(`/audio/take.${ext.toUpperCase()}`)).toBe('audio');
            }
        });

        it('rejects unsupported extensions, empty paths, and malformed characters', () => {
            expect(classifyExternalOpenPath('')).toBeNull();
            expect(classifyExternalOpenPath('   ')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/notes.txt')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/project.json')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/payload.exe')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/.sourdaw')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/evil\0.sourdaw')).toBeNull();
            expect(classifyExternalOpenPath('/tmp/bad\uFFFD.sourdaw')).toBeNull();
        });
    });

    describe('extractExternalFilePathsFromArgv', () => {
        it('skips packaged vs defaultApp launcher args, flags, and unrelated arguments while handling -- and file:// URIs', () => {
            const cwd = '/work/sessions';
            const songUri = pathToFileURL('/shared/My Song.sourdaw').href;

            expect(
                extractExternalFilePathsFromArgv({
                    argv: [
                        '/Applications/Sourdaw.app/Contents/MacOS/Sourdaw',
                        '--ozone-platform=x11',
                        '-v',
                        'relative.sourdaw',
                        songUri,
                        'file://remote-host/share/song.sourdaw',
                        'notes.txt',
                        'file://%zz',
                        '--',
                        '-dash-track.wav',
                        'melody.MIDI',
                    ],
                    isDefaultApp: false,
                    workingDirectory: cwd,
                })
            ).toEqual([
                resolve(cwd, 'relative.sourdaw'),
                '/shared/My Song.sourdaw',
                resolve(cwd, '-dash-track.wav'),
                resolve(cwd, 'melody.MIDI'),
            ]);

            expect(
                extractExternalFilePathsFromArgv({
                    argv: ['/usr/bin/electron', 'electron/out/main.js', '--inspect', 'first.sourdaw'],
                    isDefaultApp: true,
                    workingDirectory: cwd,
                })
            ).toEqual([resolve(cwd, 'first.sourdaw')]);
        });
    });

    describe('validateExternalFilePath', () => {
        it('accepts real regular files and canonicalizes valid same-kind symlinks', async () => {
            const dir = makeTempDir();
            const projectPath = join(dir, 'song.sourdaw');
            const audioPath = join(dir, 'kick.wav');
            const midiPath = join(dir, 'chords.mid');
            const aliasPath = join(dir, 'alias.sourdaw');
            writeFileSync(projectPath, '{}');
            writeFileSync(audioPath, 'RIFF');
            writeFileSync(midiPath, 'MThd');
            symlinkSync(projectPath, aliasPath);

            const realProject = await validateExternalFilePath(projectPath);
            const realAudio = await validateExternalFilePath(audioPath);
            const realMidi = await validateExternalFilePath(midiPath);
            const realAlias = await validateExternalFilePath(aliasPath);

            expect(realProject?.kind).toBe('project');
            expect(realAudio?.kind).toBe('audio');
            expect(realMidi?.kind).toBe('midi');
            expect(realAlias).toEqual({ kind: 'project', path: realProject?.path });
        });

        it('rejects relative paths, missing files, directories, and symlinks changing file kind or targeting arbitrary files', async () => {
            const dir = makeTempDir();
            const secretPath = join(dir, 'secret.txt');
            const wavPath = join(dir, 'track.wav');
            const evilSymlink = join(dir, 'evil.sourdaw');
            const mismatchSymlink = join(dir, 'song.sourdaw');
            const directoryPath = join(dir, 'folder.sourdaw');
            writeFileSync(secretPath, 'secret');
            writeFileSync(wavPath, 'RIFF');
            symlinkSync(secretPath, evilSymlink);
            symlinkSync(wavPath, mismatchSymlink);
            mkdirSync(directoryPath);

            await expect(validateExternalFilePath('relative.sourdaw')).resolves.toBeNull();
            await expect(validateExternalFilePath(join(dir, 'missing.sourdaw'))).resolves.toBeNull();
            await expect(validateExternalFilePath(directoryPath)).resolves.toBeNull();
            await expect(validateExternalFilePath(evilSymlink)).resolves.toBeNull();
            await expect(validateExternalFilePath(mismatchSymlink)).resolves.toBeNull();
        });
    });

    describe('createExternalFileOpenCoordinator', () => {
        it('buffers startup paths until markReady, grants read-only non-recursively before dispatch, and preserves arrival order', async () => {
            const events: string[] = [];
            const dispatched: NativeMenuIntent[] = [];
            const grantPath = vi.fn(async (filePath: string, mode: 'read' | 'readwrite', recursive: boolean) => {
                events.push(`grant:${filePath}:${mode}:${String(recursive)}`);
            });
            const focusMainWindow = vi.fn(() => {
                events.push('focus');
            });
            const dispatch = vi.fn((intent: NativeMenuIntent) => {
                events.push(`dispatch:${intent.action}:${intent.filePath ?? ''}`);
                dispatched.push(intent);
            });
            const coordinator = createExternalFileOpenCoordinator({
                getNativeHost: () => ({ grantPath }),
                dispatch,
                focusMainWindow,
                isDefaultApp: false,
                validatePath: async (rawPath) => {
                    const kind = classifyExternalOpenPath(rawPath);
                    return kind === null ? null : { kind, path: `/canonical${rawPath}` };
                },
            });

            coordinator.enqueuePath('/song.sourdaw');
            coordinator.enqueueArgv(['Sourdaw', '/drums.wav', '/lead.mid'], '/cwd');

            expect(grantPath).not.toHaveBeenCalled();
            expect(dispatch).not.toHaveBeenCalled();

            coordinator.markReady();
            await coordinator.whenIdle();

            expect(dispatched).toEqual([
                { action: 'project:open-file', filePath: '/canonical/song.sourdaw' },
                { action: 'project:open-audio-file', filePath: '/canonical/drums.wav' },
                { action: 'project:open-midi-file', filePath: '/canonical/lead.mid' },
            ]);
            expect(events).toEqual([
                'grant:/canonical/song.sourdaw:read:false',
                'focus',
                'dispatch:project:open-file:/canonical/song.sourdaw',
                'grant:/canonical/drums.wav:read:false',
                'focus',
                'dispatch:project:open-audio-file:/canonical/drums.wav',
                'grant:/canonical/lead.mid:read:false',
                'focus',
                'dispatch:project:open-midi-file:/canonical/lead.mid',
            ]);
        });

        it('never dispatches when validation fails or grantPath rejects', async () => {
            const grantPath = vi.fn(async () => {
                throw new Error('grant refused');
            });
            const dispatch = vi.fn();
            const focusMainWindow = vi.fn();
            const logWarn = vi.fn();
            const coordinator = createExternalFileOpenCoordinator({
                getNativeHost: () => ({ grantPath }),
                dispatch,
                focusMainWindow,
                isDefaultApp: false,
                validatePath: async (rawPath) =>
                    rawPath === '/bad.sourdaw' ? null : { kind: 'project', path: rawPath },
                logWarn,
            });

            coordinator.markReady();
            coordinator.enqueuePath('/bad.sourdaw');
            coordinator.enqueuePath('/unreadable.sourdaw');
            await coordinator.whenIdle();

            expect(grantPath).toHaveBeenCalledTimes(1);
            expect(grantPath).toHaveBeenCalledWith('/unreadable.sourdaw', 'read', false);
            expect(focusMainWindow).not.toHaveBeenCalled();
            expect(dispatch).not.toHaveBeenCalled();
            expect(logWarn).toHaveBeenCalledTimes(2);
        });

        it('fails closed without focusing or dispatching when the native host is unavailable', async () => {
            const dispatch = vi.fn();
            const focusMainWindow = vi.fn();
            const logWarn = vi.fn();
            const coordinator = createExternalFileOpenCoordinator({
                getNativeHost: () => undefined,
                dispatch,
                focusMainWindow,
                isDefaultApp: false,
                validatePath: async (rawPath) => ({ kind: 'project', path: rawPath }),
                logWarn,
            });

            coordinator.markReady();
            coordinator.enqueuePath('/projects/song.sourdaw');
            await coordinator.whenIdle();

            expect(focusMainWindow).not.toHaveBeenCalled();
            expect(dispatch).not.toHaveBeenCalled();
            expect(logWarn).toHaveBeenCalledTimes(1);
        });
    });

    describe('electron-builder.yml file associations', () => {
        const configPath = resolve(import.meta.dirname, '../../electron-builder.yml');
        const config = parseYaml(readFileSync(configPath, 'utf8')) as ElectronBuilderConfig;

        it('declares macOS owner icon and UTType for .sourdaw plus alternate handlers for MIDI and full audio roster', () => {
            const docTypes = config.mac?.extendInfo?.CFBundleDocumentTypes ?? [];
            const projectType = docTypes.find((entry) => entry.CFBundleTypeName === 'Sourdaw Project');
            const midiType = docTypes.find((entry) => entry.CFBundleTypeName === 'MIDI File');
            const audioType = docTypes.find((entry) => entry.CFBundleTypeName === 'Audio File');

            expect(projectType).toEqual({
                CFBundleTypeName: 'Sourdaw Project',
                CFBundleTypeRole: 'Editor',
                LSHandlerRank: 'Owner',
                CFBundleTypeIconFile: 'icon.icns',
                CFBundleTypeExtensions: ['sourdaw'],
                LSItemContentTypes: ['com.sourdaw.project'],
            });
            expect(midiType).toEqual({
                CFBundleTypeName: 'MIDI File',
                CFBundleTypeRole: 'Editor',
                LSHandlerRank: 'Alternate',
                CFBundleTypeExtensions: ['mid', 'midi'],
            });
            expect(audioType).toEqual({
                CFBundleTypeName: 'Audio File',
                CFBundleTypeRole: 'Editor',
                LSHandlerRank: 'Alternate',
                CFBundleTypeExtensions: [...AUDIO_EXTENSION_ROSTER],
            });

            const exportedUti = config.mac?.extendInfo?.UTExportedTypeDeclarations?.find(
                (entry) => entry.UTTypeIdentifier === 'com.sourdaw.project'
            );
            expect(exportedUti).toMatchObject({
                UTTypeIdentifier: 'com.sourdaw.project',
                UTTypeIconFile: 'icon.icns',
                UTTypeConformsTo: ['public.data', 'public.content'],
                UTTypeTagSpecification: { 'public.filename-extension': ['sourdaw'] },
            });
        });

        it('registers only .sourdaw on Windows and separates Linux project association from audio/MIDI MIME types', () => {
            expect(config.win?.fileAssociations).toEqual([
                {
                    ext: 'sourdaw',
                    name: 'Sourdaw Project',
                    description: 'Sourdaw Project File',
                    icon: 'icons/icon.ico',
                    role: 'Editor',
                },
            ]);
            expect(config.linux?.fileAssociations).toEqual([
                {
                    ext: 'sourdaw',
                    name: 'Sourdaw Project',
                    mimeType: 'application/x-sourdaw-project',
                },
            ]);
            expect(config.linux?.mimeTypes).toEqual([
                'audio/wav',
                'audio/x-wav',
                'audio/mpeg',
                'audio/ogg',
                'audio/flac',
                'audio/aiff',
                'audio/x-aiff',
                'audio/aac',
                'audio/mp4',
                'audio/webm',
                'audio/opus',
                'audio/midi',
                'audio/x-midi',
            ]);
        });
    });
});
