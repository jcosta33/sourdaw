// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, it } from 'vitest';

const addonPath = resolve('crates/sourdaw-native/sourdaw-native.node');

it.runIf(existsSync(addonPath))('delivers native pitch progress as event name and payload arguments', async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-event-arity-')));
    const scope = join(directory, '.sourdaw-native-runtime-scopes-v1', randomUUID());
    mkdirSync(scope, { recursive: true, mode: 0o700 });
    const audioPath = join(directory, 'synthetic.wav');
    const frames = 4096;
    const audio = Buffer.alloc(44 + frames * 2);
    audio.write('RIFF', 0);
    audio.writeUInt32LE(audio.length - 8, 4);
    audio.write('WAVEfmt ', 8);
    audio.writeUInt32LE(16, 16);
    audio.writeUInt16LE(1, 20);
    audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(44100, 24);
    audio.writeUInt32LE(88200, 28);
    audio.writeUInt16LE(2, 32);
    audio.writeUInt16LE(16, 34);
    audio.write('data', 36);
    audio.writeUInt32LE(frames * 2, 40);
    for (let index = 0; index < frames; index++) {
        audio.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * index) / 44100)), 44 + index * 2);
    }
    writeFileSync(audioPath, audio);

    const addon: {
        SourdawNative: {
            withRuntimeScopeV1: (
                callback: (...args: unknown[]) => void,
                root: string
            ) => {
                grantPath: (path: string, mode: string, recursive: boolean) => Promise<void>;
                analyzePitch: (id: string, path: string) => Promise<unknown>;
                shutdown: () => void;
            };
        };
    } = createRequire(import.meta.url)(addonPath);
    const calls: unknown[][] = [];
    const host = addon.SourdawNative.withRuntimeScopeV1((...args) => calls.push(args), scope);
    try {
        await host.grantPath(audioPath, 'read', false);
        await host.analyzePitch('synthetic-run', audioPath);
        await expect
            .poll(() => calls.at(-1))
            .toEqual(['pitch-analysis-progress', { analysisId: 'synthetic-run', progress: 1 }]);
        expect(calls.every((args) => args.length === 2 && args[0] === 'pitch-analysis-progress')).toBe(true);
    } finally {
        host.shutdown();
        rmSync(directory, { recursive: true, force: true });
    }
});
