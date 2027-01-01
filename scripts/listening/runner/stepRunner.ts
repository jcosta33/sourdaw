import { captureExport, captureLoopback } from './captureSteps';
import { assertNever } from './harnessError';
import { seekToBar, setLoopBars } from './loopSteps';
import { verifyRouting } from './routingChecks';
import { recordStep } from './runRecord';
import { isPlaying, pressPlay, pressStop, setLoopEnabled } from './transportDriver';

import type { ScenarioStep } from '../scenarioTypes';
import type { RunContext } from './runContext';
import type { CaptureRecord } from './runRecord';

const WAIT_SLICE_MS = 250;

export function describeStep(step: ScenarioStep): string {
    switch (step.kind) {
        case 'setLoop':
            return `setLoop bars ${step.startBar} -> ${step.endBar} (end exclusive)`;
        case 'seek':
            return `seek bar ${step.bar}`;
        case 'wait':
            return `wait ${step.seconds} s`;
        case 'capture':
            return `capture "${step.id}" (${step.capture.kind})`;
        case 'loopOff':
        case 'play':
        case 'stop':
            return step.kind;
        default:
            return assertNever(step);
    }
}

async function waitSeconds(context: RunContext, seconds: number): Promise<{ seconds: number }> {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
        context.state.watch.assertHeld();
        await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_SLICE_MS, deadline - Date.now())));
    }
    return { seconds };
}

async function playStep(context: RunContext): Promise<{ playing: boolean }> {
    await verifyRouting(context.page, context.record, 'before play step');
    await pressPlay(context.page);
    return { playing: await isPlaying(context.page) };
}

/** Stops the transport only; the output watch stays armed, because tails, previews and UI sounds can still play. */
async function stopStep(context: RunContext): Promise<{ playing: boolean }> {
    await pressStop(context.page);
    return { playing: await isPlaying(context.page) };
}

async function captureStep(context: RunContext, step: Extract<ScenarioStep, { kind: 'capture' }>): Promise<unknown> {
    const { capture } = step;
    let captured: CaptureRecord;
    if (capture.kind === 'export') {
        captured = await captureExport(context, step.id, capture.range);
    } else {
        captured = await captureLoopback(context, step.id, capture);
    }
    context.record.captures.push(captured);
    return { id: captured.id, path: captured.path, sha256: captured.sha256, detail: captured.detail };
}

function runStep(context: RunContext, step: ScenarioStep): Promise<unknown> {
    switch (step.kind) {
        case 'setLoop':
            return setLoopBars(context, step.startBar, step.endBar);
        case 'loopOff':
            return setLoopEnabled(context.page, false).then(() => ({ loopEnabled: false }));
        case 'seek':
            return seekToBar(context, step.bar);
        case 'play':
            return playStep(context);
        case 'stop':
            return stopStep(context);
        case 'wait':
            return waitSeconds(context, step.seconds);
        case 'capture':
            return captureStep(context, step);
        default:
            return assertNever(step);
    }
}

/** Runs the steps in order; the first failure stops the run and is recorded on its step. */
export async function executeSteps(context: RunContext): Promise<void> {
    for (const step of context.scenario.steps) {
        await recordStep(context.record, context.progress, step.kind, describeStep(step), () => runStep(context, step));
    }
}
