import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mixToMono } from '../dsp';
import { readWav, writeWav } from '../readWav';
import { readDefaultDeviceAsync } from '../runner/audioDevices';
import { HarnessError } from '../runner/harnessError';
import { refuseUnderTest } from '../runner/hostInterlock';

export type LoopbackAudioBackend = {
    readDefaultDevices: () => Promise<{ input: string; output: string }>;
    recordAmbient: (options: { sampleRate: number; durationSeconds: number; device?: string }) => Promise<Float32Array>;
    playAndRecord: (options: {
        playbackSamples: Float32Array;
        sampleRate: number;
        captureDurationSeconds: number;
        device?: string;
    }) => Promise<Float32Array>;
};

type CaptureTool = 'rec' | 'ffmpeg';

function detectCaptureTool(): CaptureTool {
    for (const candidate of ['rec', 'ffmpeg'] as const) {
        const result = spawnSync('which', [candidate], { stdio: 'ignore' });
        if (result.status === 0) {
            return candidate;
        }
    }
    throw new HarnessError(
        'No hardware audio capture CLI found (checked `rec` from sox and `ffmpeg`). ' +
            'Install `sox` or `ffmpeg`, or run offline WAV analysis with --reference and --capture.'
    );
}

function buildCaptureArgs(
    tool: CaptureTool,
    outWavPath: string,
    sampleRate: number,
    durationSeconds: number,
    device?: string
): { command: string; args: string[] } {
    const durationText = durationSeconds.toFixed(3);
    if (tool === 'rec') {
        const args = [
            '-q',
            '-r',
            String(sampleRate),
            '-c',
            '1',
            '-b',
            '32',
            '-e',
            'floating-point',
            outWavPath,
            'trim',
            '0',
            durationText,
        ];
        if (device) {
            return { command: 'sox', args: ['-t', 'coreaudio', device, ...args] };
        }
        return { command: 'rec', args };
    }
    const inputTarget = device ? `:${device}` : ':0';
    return {
        command: 'ffmpeg',
        args: [
            '-y',
            '-loglevel',
            'error',
            '-f',
            'avfoundation',
            '-i',
            inputTarget,
            '-t',
            durationText,
            '-ar',
            String(sampleRate),
            '-ac',
            '1',
            '-c:a',
            'pcm_f32le',
            outWavPath,
        ],
    };
}

function runCommand(command: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, [...args], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        const onAbort = (): void => {
            if (!child.killed && child.exitCode === null) {
                child.kill('SIGTERM');
            }
        };
        if (signal) {
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
        }
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', (error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(new HarnessError(`${command} failed to start: ${error.message}`));
        });
        child.on('close', (code) => {
            signal?.removeEventListener('abort', onAbort);
            if (code === 0) {
                resolve();
                return;
            }
            reject(new HarnessError(`${command} exited with code ${code ?? 'null'}: ${stderr.trim()}`));
        });
    });
}

function loadCapturedMono(wavPath: string): Float32Array {
    const bytes = readFileSync(wavPath);
    const wav = readWav(bytes);
    return mixToMono(wav.channels, wav.length);
}

/**
 * Creates the default macOS CLI hardware-loopback backend.
 * Every entry point calls `refuseUnderTest` so Vitest specs can never reach real devices.
 */
export function createLiveLoopbackAudioBackend(): LoopbackAudioBackend {
    return {
        async readDefaultDevices() {
            refuseUnderTest('Hardware loopback device inspection');
            const [input, output] = await Promise.all([
                readDefaultDeviceAsync('input'),
                readDefaultDeviceAsync('output'),
            ]);
            return { input, output };
        },

        async recordAmbient({ sampleRate, durationSeconds, device }) {
            refuseUnderTest('Hardware loopback ambient recording');
            const tool = detectCaptureTool();
            const tempDir = mkdtempSync(join(tmpdir(), 'sourdaw-loopback-ambient-'));
            try {
                const capturePath = join(tempDir, 'ambient.wav');
                const { command, args } = buildCaptureArgs(tool, capturePath, sampleRate, durationSeconds, device);
                await runCommand(command, args);
                return loadCapturedMono(capturePath);
            } finally {
                rmSync(tempDir, { recursive: true, force: true });
            }
        },

        async playAndRecord({ playbackSamples, sampleRate, captureDurationSeconds, device }) {
            refuseUnderTest('Hardware loopback playback and recording');
            const tool = detectCaptureTool();
            const tempDir = mkdtempSync(join(tmpdir(), 'sourdaw-loopback-pass-'));
            try {
                const playbackPath = join(tempDir, 'playback.wav');
                const capturePath = join(tempDir, 'capture.wav');
                const wavBytes = writeWav({ sampleRate, channels: [playbackSamples], format: 'float32' });
                writeFileSync(playbackPath, wavBytes);

                const { command, args } = buildCaptureArgs(
                    tool,
                    capturePath,
                    sampleRate,
                    captureDurationSeconds,
                    device
                );
                const controller = new AbortController();
                const abortOnFailure = (promise: Promise<void>): Promise<void> =>
                    promise.catch((error: unknown) => {
                        controller.abort();
                        throw error;
                    });
                const capturePromise = abortOnFailure(runCommand(command, args, controller.signal));
                const playPromise = abortOnFailure(runCommand('afplay', [playbackPath], controller.signal));
                const [captureResult, playResult] = await Promise.allSettled([capturePromise, playPromise]);
                if (captureResult.status === 'rejected') {
                    throw captureResult.reason;
                }
                if (playResult.status === 'rejected') {
                    throw playResult.reason;
                }
                return loadCapturedMono(capturePath);
            } finally {
                rmSync(tempDir, { recursive: true, force: true });
            }
        },
    };
}
