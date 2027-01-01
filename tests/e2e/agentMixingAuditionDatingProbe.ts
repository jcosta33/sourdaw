import { type Page } from '@playwright/test';

import type {
    AuditionFit,
    AuditionReference,
    Invocation,
    OnsetCrossing,
    ProbeBlock,
    ReferenceEvidence,
    SourceStart,
} from './agentMixingAuditionProbeContract';

export async function installAuditionDatingProbe(page: Page): Promise<void> {
    await page.evaluate(() => {
        const runtime = window.__sourdawAuditionProbeRuntime;
        if (runtime === undefined) {
            throw new Error('The audition probe output phase must be installed before dating.');
        }
        const QUANTUM = 128;
        const PREFIX = 256;
        const FIT_DELAY = 4 * QUANTUM;
        const FIT_BLOCKS = 8;

        type DatedBlock = ProbeBlock & { clock: ProbeBlock['clock'] & { native: number } };

        function hasNativeDate(block: ProbeBlock): block is DatedBlock {
            const { native, ordinal, length } = block.clock;
            return (
                native !== null &&
                Number.isSafeInteger(native) &&
                native % QUANTUM === 0 &&
                Number.isSafeInteger(ordinal) &&
                length === QUANTUM
            );
        }

        function datedWindow(blocks: ProbeBlock[], from: number, until: number): DatedBlock[] | null {
            const index = blocks.findIndex((block) => block.clock.native === from);
            const count = (until - from) / QUANTUM;
            if (index < 0 || blocks.length - index < count) {
                return null;
            }
            const window = blocks.slice(index, index + count);
            const ordinal = window[0].clock.ordinal;
            if (
                window.every(
                    (block, i): block is DatedBlock =>
                        hasNativeDate(block) &&
                        block.clock.native === from + i * QUANTUM &&
                        block.clock.ordinal === ordinal + i
                )
            ) {
                return window;
            }
            return null;
        }

        function matchingPrefix(
            samples: ReadonlyArray<number> | Float32Array,
            index: number,
            prefix: number[],
            gain: number
        ) {
            return prefix.every((expected, i) => Math.fround(samples[index + i] * gain) === expected);
        }

        function sourcePrefixUnique(source: Float32Array, gain: number, prefix: number[], first: number) {
            for (let i = 0; i + PREFIX <= source.length; i++) {
                if (i !== first && matchingPrefix(source, i, prefix, gain)) {
                    return false;
                }
            }
            return true;
        }

        function outputPrefixDates(samples: number[], windowStart: number, prefix: number[]) {
            const dates: number[] = [];
            for (let i = 0; i + prefix.length <= samples.length; i++) {
                if (matchingPrefix(samples, i, prefix, 1)) {
                    dates.push(windowStart + i);
                }
            }
            return dates;
        }

        function onsetAgrees(onset: OnsetCrossing | null, origin: number, source: Float32Array) {
            if (onset === null || onset.native === null) {
                return true;
            }
            const offset = onset.native - origin;
            if (onset.length !== QUANTUM || offset < 0) {
                return false;
            }
            return (
                source.subarray(offset, offset + QUANTUM).findIndex((sample) => Math.abs(sample) >= onset.threshold) ===
                onset.index
            );
        }

        function fitAuditionPcm(
            fitted: ProbeBlock[],
            audioFrame: number,
            startFrame: number,
            expected: Float32Array,
            gain: number
        ): AuditionFit {
            let residual = Infinity;
            let bestShift = 0;
            for (let shift = -256; shift <= 256; shift++) {
                let maximum = 0;
                for (const block of fitted) {
                    for (let index = 0; index < block.selected.length; index++) {
                        const expectedIndex = block.frame - audioFrame + index + shift;
                        maximum = Math.max(
                            maximum,
                            Math.abs(block.selected[index] - (expected[expectedIndex] ?? 0) * gain)
                        );
                    }
                }
                if (maximum < residual || (maximum === residual && Math.abs(shift) < Math.abs(bestShift))) {
                    residual = maximum;
                    bestShift = shift;
                }
            }
            return {
                residual,
                bestShift,
                audioFrame,
                startLagFrames: audioFrame - startFrame,
                count: 1024,
                windowEndFrame: fitted.at(-1)!.frame + QUANTUM,
                outputEnergy: fitted.reduce((sum, block) => sum + block.selected.reduce((n, x) => n + x * x, 0), 0),
                upstreamEnergy: fitted.reduce((sum, block) => sum + block.upstream.reduce((n, x) => n + x * x, 0), 0),
            };
        }

        function ownsStart(invocation: Invocation, side: SourceStart['side'], buffer: AudioBuffer, startCount: number) {
            const { start } = invocation;
            return (
                startCount === 1 &&
                start.accepted &&
                invocation.immediate &&
                start.side === side &&
                invocation.buffer === buffer &&
                start.frames === buffer.length &&
                start.frames === start.expectedFrames &&
                start.gain > 0 &&
                start.gain <= 1 &&
                start.gain === Math.fround(start.expectedGain)
            );
        }

        function invocationBracket(before: number, after: number) {
            return (
                Number.isSafeInteger(before) &&
                Number.isSafeInteger(after) &&
                before >= QUANTUM &&
                before % QUANTUM === 0 &&
                after % QUANTUM === 0 &&
                before <= after &&
                after - before <= QUANTUM
            );
        }

        function lastDate(blocks: ProbeBlock[]) {
            return blocks.findLast(hasNativeDate)?.clock.native ?? -1;
        }

        function dateAuditionPcm(
            blocks: ProbeBlock[],
            invocation: Invocation,
            startCount: number,
            side: SourceStart['side'],
            buffer: AudioBuffer,
            tapScheduled: boolean,
            onset: OnsetCrossing | null
        ): AuditionReference {
            const { start, before, after } = invocation;
            const evidence: ReferenceEvidence = { invocation: [before, after], onset };
            const refused = (reason: string): AuditionReference => ({ status: 'refused', reason, evidence });
            if (!ownsStart(invocation, side, buffer, startCount) || !invocationBracket(before, after)) {
                return refused(
                    'the accepted immediate start does not own the armed retained source or invocation bracket'
                );
            }
            if (!tapScheduled) {
                return refused('the selected-output phase was not scheduled');
            }
            const source = buffer.getChannelData(0);
            const first = source.findIndex((sample) => sample !== 0);
            if (first < 0 || first + PREFIX > source.length || first + PREFIX > FIT_DELAY) {
                return refused('the retained source has no complete early sounding prefix');
            }

            // currentTime bounds plausible origins around the native call and its next render quantum.
            // The whole independently dated search window must have exactly one complete match.
            const searchStart = before - QUANTUM;
            const lastOrigin = after + QUANTUM;
            const searchEnd = Math.ceil((lastOrigin + first + PREFIX) / QUANTUM) * QUANTUM;
            evidence.search = [searchStart, searchEnd];
            const expired =
                blocks.length - invocation.capturedBlocks >= 64 + Math.ceil((before - start.frame) / QUANTUM);
            const pending = (until: number, reason: string): AuditionReference =>
                expired || lastDate(blocks) >= until - QUANTUM ? refused(reason) : { status: 'pending' };
            const window = datedWindow(blocks, searchStart, searchEnd);
            if (window === null) {
                return pending(searchEnd, 'the complete prefix search lacks consecutive admitted native dates');
            }
            if (window.some(({ selected }) => selected.length > 0 && selected.length !== QUANTUM)) {
                return refused('the prefix search contains a partial output quantum');
            }
            const known = Array.from(source.subarray(first, first + PREFIX), (sample) =>
                Math.fround(sample * start.gain)
            );
            if (known[0] === 0 || !sourcePrefixUnique(source, start.gain, known, first)) {
                return refused('the gained prefix is not unique in the retained source');
            }
            const samples = window.flatMap(({ selected }) =>
                selected.length === 0 ? Array<number>(QUANTUM).fill(0) : selected
            );
            const dates = outputPrefixDates(samples, searchStart, known);
            evidence.matches = dates.slice(0, 4);
            if (dates.length !== 1) {
                return refused(dates.length === 0 ? 'the known gained prefix is absent' : 'competing gained prefixes');
            }
            const sound = dates[0];
            const origin = sound - first;
            evidence.firstSound = sound;
            evidence.prefix = [sound, sound + PREFIX];
            if (origin < before || origin > lastOrigin || origin % QUANTUM !== 0) {
                return refused('the dated prefix conflicts with the immediate start');
            }
            const sounded = window.filter(
                ({ clock }) => clock.native < sound + PREFIX && clock.native + QUANTUM > sound
            );
            if (sounded.some(({ selected }) => selected.length !== QUANTUM)) {
                return refused('the prefix contains a missing output quantum');
            }
            if (!onsetAgrees(onset, origin, source)) {
                return refused('independently dated pre-gain input conflicts with the selected output');
            }

            const fitStart = Math.max(origin + FIT_DELAY, searchEnd);
            const fitEnd = fitStart + FIT_BLOCKS * QUANTUM;
            const fit = datedWindow(blocks, fitStart, fitEnd);
            if (fit === null) {
                return pending(fitEnd, 'the fit lacks eight consecutive native output quanta at the source fence');
            }
            evidence.fitted = fit.map(({ clock }) => clock.native);
            if (fit.some(({ selected }) => selected.length !== QUANTUM)) {
                return refused('the fit has a missing or partial PCM quantum');
            }
            const fitted = fit.map((block) => ({ ...block, frame: block.clock.native }));
            return {
                status: 'dated',
                result: fitAuditionPcm(fitted, origin, start.frame, source, start.expectedGain),
                evidence,
            };
        }
        const reference = (): AuditionReference => {
            const invocation = runtime.invocation;
            const armedSide = runtime.armedSide;
            if (invocation === null || armedSide === null) {
                return { status: 'pending' };
            }
            return dateAuditionPcm(
                runtime.blocks,
                invocation,
                runtime.starts.length,
                armedSide,
                runtime.sideBuffer(armedSide),
                runtime.tapPhase === 'scheduled',
                runtime.onsetCrossing
            );
        };

        const boundaryControls = (origin: number) => {
            const admitted = runtime.invocation;
            const side = runtime.armedSide;
            if (admitted === null || side === null) {
                throw new Error('Boundary controls require an admitted source.');
            }
            const run = (before: number, after: number) =>
                dateAuditionPcm(
                    runtime.blocks,
                    { ...admitted, before, after },
                    runtime.starts.length,
                    side,
                    runtime.sideBuffer(side),
                    runtime.tapPhase === 'scheduled',
                    runtime.onsetCrossing
                );
            return {
                upper: run(origin - 2 * QUANTUM, origin - QUANTUM),
                earliest: run(origin, origin + QUANTUM),
                outside: run(origin + QUANTUM, origin + 2 * QUANTUM),
            };
        };

        runtime.fitAuditionPcm = fitAuditionPcm;
        runtime.residual = reference;
        runtime.boundaryControls = boundaryControls;
    });
}
