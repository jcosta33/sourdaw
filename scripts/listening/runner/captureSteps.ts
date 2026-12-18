import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeWav } from '../readWav';

import { startEngineSampler, summarizeEngineTitles } from './engineProbe';
import { runExport } from './exportDriver';
import { HarnessError, logIgnored } from './harnessError';
import { recordLoopback } from './loopbackCapture';
import { seekToBar } from './loopSteps';
import { watchOutput } from './outputGuard';
import { verifyRouting } from './routingChecks';
import { isPlaying, pressPlay, pressStop } from './transportDriver';

import type { CaptureSpec } from '../scenarioTypes';
import type { EngineObservation, EngineSampler } from './engineProbe';
import type { RunContext } from './runContext';
import type { CaptureRecord } from './runRecord';

export function capturePath(runDir: string, id: string): string {
    return join(runDir, 'captures', `${id}.wav`);
}

function describeFile(id: string, kind: CaptureRecord['kind'], path: string, detail: unknown): CaptureRecord {
    const bytes = readFileSync(path);
    return { id, kind, path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, detail };
}

/** Starts watching the default output; a change presses Stop at once. */
export function startOutputWatch(context: RunContext): void {
    context.state.watch?.stop();
    context.state.watch = watchOutput(() => {
        void context.page
            .getByTestId('transport-stop')
            .click({ timeout: 5000 })
            .catch(logIgnored('Stop after the output changed'));
    });
}

export function stopOutputWatch(context: RunContext): void {
    context.state.watch?.stop();
    context.state.watch = null;
}

export async function captureExport(
    context: RunContext,
    id: string,
    range: Extract<CaptureSpec, { kind: 'export' }>['range']
): Promise<CaptureRecord> {
    if (await isPlaying(context.page)) {
        await pressStop(context.page);
    }
    if (range === 'loop' && context.state.loopBeats === null) {
        throw new HarnessError(`Capture "${id}" exports the loop region but the scenario set no loop before it.`);
    }
    mkdirSync(join(context.runDir, 'captures'), { recursive: true });
    const target = capturePath(context.runDir, id);
    const exported = await runExport(context.page, context.app, target, range);
    return describeFile(id, 'export', target, { choices: exported.choices, bytes: exported.bytes });
}

export async function captureLoopback(
    context: RunContext,
    id: string,
    spec: Extract<CaptureSpec, { kind: 'loopback' }>
): Promise<CaptureRecord> {
    const { page } = context;
    if (spec.fromBar !== undefined) {
        await pressStopIfPlaying(context);
        await seekToBar(context, spec.fromBar);
    }
    await verifyRouting(page, context.record, `before loopback capture "${id}"`);
    startOutputWatch(context);
    const live: { sampler: EngineSampler | null } = { sampler: null };
    try {
        const watch = context.state.watch;
        const captured = await recordLoopback(page, spec.seconds, {
            startPlayback: async () => {
                await verifyRouting(page, context.record, `before play for capture "${id}"`);
                await pressPlay(page);
                live.sampler = startEngineSampler(page);
            },
            assertOutputHeld: () => watch?.assertHeld(),
        });
        // Read the engine while the transport still rolls; after Stop the title describes an idle engine.
        const engine = await stopSampler(live);
        context.record.engines[id] = engine;
        await pressStop(page);
        mkdirSync(join(context.runDir, 'captures'), { recursive: true });
        const target = capturePath(context.runDir, id);
        writeFileSync(
            target,
            writeWav({ sampleRate: captured.sampleRate, channels: [captured.samples], format: 'float32' })
        );
        return describeFile(id, 'loopback', target, {
            seconds: spec.seconds,
            fromBar: spec.fromBar ?? null,
            sampleRate: captured.sampleRate,
            frames: captured.samples.length,
            playPressedAtFrame: captured.playPressedAtFrame,
            playPressedAtSeconds: captured.playPressedAtFrame / captured.sampleRate,
            engine,
            windows: captured.windows,
            channels: 'mono (receive worklet averages the input channels)',
        });
    } finally {
        await stopSampler(live);
        stopOutputWatch(context);
        if (await isPlaying(page).catch(() => false)) {
            await pressStop(page).catch(logIgnored('Stop after the capture'));
        }
    }
}

/** Stops the sampler if one runs; an absent sampler reads as an observation with no samples. */
async function stopSampler(live: { sampler: EngineSampler | null }): Promise<EngineObservation> {
    const { sampler } = live;
    live.sampler = null;
    if (sampler === null) {
        return summarizeEngineTitles([]);
    }
    return sampler.stop();
}

async function pressStopIfPlaying(context: RunContext): Promise<void> {
    if (await isPlaying(context.page)) {
        await pressStop(context.page);
    }
}
