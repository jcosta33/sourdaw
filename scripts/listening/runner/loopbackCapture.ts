import { blackHoleCaptureAllowsHiddenDefault } from '../../desktopGrandBouleAuditionDrive';
import { captureAdmissionFailure, captureBlackHole, captureReadFailure } from '../../desktopGrandBouleCapture';

import { HarnessError, logIgnored } from './harnessError';
import { joinAndTrim } from './windowJoin';

import type { Page } from 'playwright';

/** About half a second per read keeps every window far inside the 262144-frame ring. */
const WINDOW_FRAMES = 192 * 128;

type CaptureWindow = { firstFrame: number; endFrame: number; sampleRate: number; values: number[] };

export type LoopbackCapture = {
    samples: Float32Array;
    sampleRate: number;
    /** Capture frame (relative to the first captured frame) at which Play had been pressed, an upper bound. */
    playPressedAtFrame: number;
    windows: number;
};

type Receiver = Awaited<ReturnType<typeof captureBlackHole>>;

async function openReceiver(page: Page): Promise<Receiver> {
    const hiddenDefault = blackHoleCaptureAllowsHiddenDefault();
    try {
        return await captureBlackHole(page, hiddenDefault);
    } catch (error) {
        throw new HarnessError(
            `Loopback capture could not start (${captureAdmissionFailure(error)}${describeCause(error)}). If macOS asked for microphone access, answer it yourself and rerun.`
        );
    }
}

/** The first line of the underlying error, as `: text`, when the admission error kept one. */
function describeCause(error: unknown): string {
    if (!(error instanceof Error) || !(error.cause instanceof Error)) {
        return '';
    }
    const [firstLine] = error.cause.message.split('\n');
    return firstLine === undefined || firstLine === '' ? '' : `: ${firstLine}`;
}

async function readWindow(receiver: Receiver, start: number): Promise<CaptureWindow> {
    try {
        return await receiver.evaluate((capture, args) => capture.sample(args.start, args.count), {
            start,
            count: WINDOW_FRAMES,
        });
    } catch (error) {
        const code = captureReadFailure(error);
        throw new HarnessError(
            `Capture window lost (${code ?? (error instanceof Error ? error.message : String(error))}); the capture was not stitched.`
        );
    }
}

export type LoopbackHooks = {
    /** Presses Play; called once the first window has been requested. */
    startPlayback: () => Promise<void>;
    /** Throws when the default output left BlackHole. */
    assertOutputHeld: () => void;
};

/**
 * Reads consecutive windows with no gap (never stitching across a lost window) until
 * `seconds` of audio exist. The first window requests a fresh start, so capture begins
 * before Play and the pre-roll is part of the recording.
 */
export async function recordLoopback(page: Page, seconds: number, hooks: LoopbackHooks): Promise<LoopbackCapture> {
    const receiver = await openReceiver(page);
    try {
        const first = readWindow(receiver, 0);
        // A failed Play must not leave this read as an unhandled rejection.
        first.catch(logIgnored('First capture window after a failed start'));
        await hooks.startPlayback();
        const playFrame = await receiver.evaluate((capture) => capture.frame());
        const opening = await first;
        const parts: Float32Array[] = [Float32Array.from(opening.values)];
        const { sampleRate } = opening;
        const wanted = Math.round(seconds * sampleRate);
        let collected = opening.values.length;
        let end = opening.endFrame;
        while (collected < wanted) {
            hooks.assertOutputHeld();
            const next = await readWindow(receiver, end);
            if (next.firstFrame !== end || next.sampleRate !== sampleRate) {
                throw new HarnessError(
                    `Capture window out of sequence: expected frame ${end}, got ${next.firstFrame}.`
                );
            }
            parts.push(Float32Array.from(next.values));
            collected += next.values.length;
            end = next.endFrame;
        }
        hooks.assertOutputHeld();
        return {
            samples: joinAndTrim(parts, wanted),
            sampleRate,
            playPressedAtFrame: Math.max(0, playFrame - opening.firstFrame),
            windows: parts.length,
        };
    } finally {
        await closeReceiver(receiver);
    }
}

async function closeReceiver(receiver: Receiver): Promise<void> {
    try {
        await receiver.evaluate((capture) => capture.close());
    } finally {
        await receiver.dispose();
    }
}
