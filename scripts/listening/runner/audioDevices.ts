import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import { HarnessError } from './harnessError';
import { refuseUnderTest } from './hostInterlock';

export type AudioKind = 'output' | 'input';
export type DeviceSnapshot = { output: string; input: string };

/** The device every live capture must route through. */
export const BLACKHOLE_DEVICE = 'BlackHole 2ch';

const SWITCH_TIMEOUT_MS = 5000;
const execFileAsync = promisify(execFile);

/** `SwitchAudioSource -c` prints the device name and a newline. */
export function parseDeviceName(stdout: string): string {
    const name = stdout.trim();
    if (name === '') {
        throw new HarnessError('SwitchAudioSource reported an empty device name.');
    }
    return name;
}

function switchAudioSource(args: readonly string[], timeoutMs: number): string {
    refuseUnderTest(`SwitchAudioSource ${args.join(' ')}`);
    try {
        return execFileSync('SwitchAudioSource', [...args], { encoding: 'utf8', timeout: timeoutMs });
    } catch (error) {
        throw new HarnessError(
            `SwitchAudioSource ${args.join(' ')} failed: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

/**
 * The default device, read without blocking the event loop. The output watch polls with this:
 * a blocking read every 250 ms stalled Playwright's Electron launch handshake until it timed out.
 */
export async function readDefaultDeviceAsync(kind: AudioKind): Promise<string> {
    const args = ['-c', '-t', kind];
    refuseUnderTest(`SwitchAudioSource ${args.join(' ')}`);
    try {
        const { stdout } = await execFileAsync('SwitchAudioSource', args, {
            encoding: 'utf8',
            timeout: SWITCH_TIMEOUT_MS,
        });
        return parseDeviceName(stdout);
    } catch (error) {
        throw new HarnessError(
            `SwitchAudioSource ${args.join(' ')} failed: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

export function readDefaultDevice(kind: AudioKind, timeoutMs: number = SWITCH_TIMEOUT_MS): string {
    return parseDeviceName(switchAudioSource(['-c', '-t', kind], timeoutMs));
}

export function snapshotDevices(): DeviceSnapshot {
    return { output: readDefaultDevice('output'), input: readDefaultDevice('input') };
}

/**
 * Switches the default output and returns what it reads back, which the caller must compare.
 * `timeoutMs` caps each of the two SwitchAudioSource calls; the emergency path passes a short one.
 */
export function setDefaultOutput(name: string, timeoutMs: number = SWITCH_TIMEOUT_MS): string {
    switchAudioSource(['-s', name, '-t', 'output'], timeoutMs);
    return readDefaultDevice('output', timeoutMs);
}
