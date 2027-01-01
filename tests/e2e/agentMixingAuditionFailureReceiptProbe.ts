import { type Page } from '@playwright/test';

import type { AuditionFit, OnsetHistory, ProbeBlock, SourceStart } from './agentMixingAuditionProbeContract';

export async function installAuditionFailureReceiptProbe(page: Page): Promise<void> {
    await page.evaluate(() => {
        const runtime = window.__sourdawAuditionProbeRuntime;
        if (runtime === undefined) {
            throw new Error('The audition probe output phase must be installed before the failure receipt.');
        }
        const blocks = runtime.blocks;
        const starts = runtime.starts;

        // Failure receipt helpers operate only on copied PCM and observer metadata.
        type Continuation = 'agrees' | 'disagrees' | 'unavailable';
        type Candidate = { block: number; index: number; date: number; continuation: Continuation };
        type ReceiptInput = { start: SourceStart; source: Float32Array; firstExpected: number };
        type OnsetRow = {
            ordinal: number;
            raw: number;
            corrected: number;
            native: number | null;
            length: number;
            firstNonzero: number;
            firstThreshold: number;
        };
        const readOnsetHistory = async () => {
            const node = runtime.onsetNode;
            if (node === null) {
                return null;
            }
            const history = await new Promise<OnsetHistory | null>((resolve) => {
                const timer = setTimeout(() => resolve(null), 500);
                runtime.onsetHistory = (value) => {
                    clearTimeout(timer);
                    resolve(value);
                };
                node.port.postMessage({ flush: true });
            });
            runtime.onsetHistory = null;
            return history;
        };
        const supportsAttribution = (start: SourceStart) =>
            starts.length === 1 &&
            Number.isFinite(start.callTime) &&
            (start.requestedWhen === null ||
                (Number.isFinite(start.requestedWhen) && start.requestedWhen <= start.callTime)) &&
            start.offset === 0 &&
            start.duration === null;
        const countSourcePrefixes = ({ source, firstExpected, start }: ReceiptInput) => {
            if (firstExpected < 0 || firstExpected + 32 > source.length) {
                return 0;
            }
            let count = 0;
            for (let i = 0; i + 32 <= source.length; i++) {
                let matches = true;
                for (let j = 0; j < 32; j++) {
                    if (Math.abs((source[i + j] - source[firstExpected + j]) * start.gain) >= 1e-5) {
                        matches = false;
                        break;
                    }
                }
                if (matches) {
                    count++;
                }
            }
            return count;
        };
        const continuationAt = (
            b: number,
            index: number,
            date: number,
            samples: number[],
            input: ReceiptInput
        ): Continuation => {
            const following = blocks[b + 2];
            if (
                b + 2 >= blocks.length ||
                following.clock.native !== date + 256 ||
                following.clock.ordinal !== blocks[b].clock.ordinal + 2 ||
                following.selected.length !== 128 ||
                input.firstExpected + 256 > input.source.length
            ) {
                return 'unavailable';
            }
            const witness = samples.concat(following.selected).slice(index, index + 256);
            const agrees = witness.every(
                (sample, j) => Math.abs(sample - input.source[input.firstExpected + j] * input.start.gain) < 1e-5
            );
            return agrees ? 'agrees' : 'disagrees';
        };
        const outputCandidatesAt = (b: number, input: ReceiptInput): Candidate[] => {
            const previous = blocks[b - 1];
            const block = blocks[b];
            const next = blocks[b + 1];
            const date = block.clock.native;
            if (
                date === null ||
                previous.clock.native !== date - 128 ||
                next.clock.native !== date + 128 ||
                previous.clock.ordinal + 1 !== block.clock.ordinal ||
                block.clock.ordinal + 1 !== next.clock.ordinal ||
                (previous.selected.length !== 128 && previous.selected.length > 0) ||
                block.selected.length !== 128 ||
                next.selected.length !== 128
            ) {
                return [];
            }
            const previousSamples = previous.selected.length === 0 ? Array<number>(128).fill(0) : previous.selected;
            const samples = previousSamples.concat(block.selected, next.selected);
            const candidates: Candidate[] = [];
            for (let i = 128; i < 256; i++) {
                const soundDate = date + i - 128;
                if (
                    soundDate < input.start.frame ||
                    soundDate > input.start.frame + 4096 ||
                    samples.slice(i - 128, i).some((sample) => Math.abs(sample) > 1e-7)
                ) {
                    continue;
                }
                const matches = samples
                    .slice(i, i + 32)
                    .every(
                        (sample, j) =>
                            Math.abs(sample - input.source[input.firstExpected + j] * input.start.gain) < 1e-5
                    );
                if (matches) {
                    candidates.push({
                        block: b,
                        index: i - 128,
                        date: soundDate,
                        continuation: continuationAt(b, i, date, samples, input),
                    });
                }
            }
            return candidates;
        };
        const findOutputCandidates = (input: ReceiptInput, supportedStart: boolean) => {
            if (
                runtime.tapPhase !== 'scheduled' ||
                !supportedStart ||
                input.firstExpected < 0 ||
                input.firstExpected + 32 > input.source.length ||
                input.start.gain <= 0
            ) {
                return [];
            }
            const candidates: Candidate[] = [];
            for (let b = 1; b + 1 < blocks.length; b++) {
                candidates.push(...outputCandidatesAt(b, input));
            }
            return candidates;
        };
        const fitDatesConsecutive = (fitted: ProbeBlock[]) =>
            fitted.every((block, index) => {
                const date = block.clock.native;
                if (date === null || block.selected.length !== 128) {
                    return false;
                }
                if (index === 0) {
                    return true;
                }
                const previous = fitted[index - 1];
                const previousDate = previous.clock.native;
                return (
                    previousDate !== null &&
                    date === previousDate + 128 &&
                    block.clock.ordinal === previous.clock.ordinal + 1
                );
            });
        const assessIndependentFit = (candidate: Candidate | null, fitted: ProbeBlock[], input: ReceiptInput) => {
            if (candidate === null || fitted.length !== 8) {
                return 'not-selected';
            }
            if (!fitDatesConsecutive(fitted)) {
                return 'unavailable';
            }
            const independentOrigin = candidate.date - input.firstExpected;
            const agrees = fitted.every((block) => {
                const date = block.clock.native;
                if (date === null) {
                    return false;
                }
                return block.selected.every((sample, index) => {
                    const expectedIndex = date - independentOrigin + index;
                    return Math.abs(sample - (input.source[expectedIndex] ?? 0) * input.start.gain) < 1e-5;
                });
            });
            return agrees ? 'agrees' : 'disagrees';
        };
        const decodeOnsetRows = (history: OnsetHistory | null) => {
            const rows: OnsetRow[] = [];
            if (history === null) {
                return rows;
            }
            for (let i = 0; i < Math.min(history.count, 512); i++) {
                const offset = ((Math.max(0, history.count - 512) + i) % 512) * 7;
                const [ordinal, raw, corrected, native, length, firstNonzero, firstThreshold] = history.rows.slice(
                    offset,
                    offset + 7
                );
                rows.push({
                    ordinal,
                    raw,
                    corrected,
                    native: native < 0 ? null : native,
                    length,
                    firstNonzero,
                    firstThreshold,
                });
            }
            return rows;
        };
        const correlateOnset = (rows: OnsetRow[], match: Candidate | null, start: SourceStart) => {
            const correlated =
                runtime.onsetPhase === 'scheduled' &&
                match !== null &&
                rows.some(
                    (row, i) =>
                        row.native !== null &&
                        row.native <= match.date &&
                        match.date < row.native + 128 &&
                        i > 0 &&
                        i + 1 < rows.length &&
                        rows[i - 1].native === row.native - 128 &&
                        rows[i + 1].native === row.native + 128
                );
            const crossingIndex = rows.findIndex((row) => row.firstThreshold >= 0);
            let nativeCandidateIndex = -1;
            if (match !== null) {
                nativeCandidateIndex = rows.findIndex(
                    (row) => row.native !== null && row.native <= match.date && match.date < row.native + 128
                );
            }
            const tentativeFrame = match === null ? start.frame : blocks[match.block].frame;
            let tentativeIndex = -1;
            if (rows.length > 0) {
                tentativeIndex = rows.reduce(
                    (best, row, index) =>
                        Math.abs(row.corrected - tentativeFrame) < Math.abs(rows[best].corrected - tentativeFrame)
                            ? index
                            : best,
                    0
                );
            }
            const candidateIndex = correlated ? nativeCandidateIndex : tentativeIndex;
            const retainedRows = rows.filter(
                (_, index) =>
                    (Math.abs(index - crossingIndex) <= 1 && crossingIndex >= 0) ||
                    (Math.abs(index - candidateIndex) <= (correlated ? 1 : 2) && candidateIndex >= 0)
            );
            return { correlated, tentativeFrame, rows: retainedRows };
        };
        const expectedRanges = (
            fitted: ProbeBlock[],
            source: Float32Array,
            origin: number | null,
            clock: 'frame' | 'native',
            margin: number
        ) => {
            const spans: { from: number; to: number }[] = [];
            let complete = origin !== null;
            if (origin !== null) {
                for (const block of fitted) {
                    const date = clock === 'frame' ? block.frame : block.clock.native;
                    if (date === null || !Number.isSafeInteger(date) || block.selected.length > 128) {
                        complete = false;
                        continue;
                    }
                    if (block.selected.length === 0) {
                        continue;
                    }
                    const from = Math.max(0, Math.min(source.length, date - origin - margin));
                    const to = Math.max(0, Math.min(source.length, date - origin + block.selected.length + margin));
                    if (from < to) {
                        spans.push({ from, to });
                    }
                }
            }
            spans.sort((a, b) => a.from - b.from);
            const merged: { from: number; to: number }[] = [];
            for (const span of spans) {
                const previous = merged.at(-1);
                if (previous !== undefined && span.from <= previous.to) {
                    previous.to = Math.max(previous.to, span.to);
                } else {
                    merged.push({ from: span.from, to: span.to });
                }
            }
            return {
                complete,
                ranges: merged.map(({ from, to }) => ({ from, samples: Array.from(source.subarray(from, to)) })),
            };
        };
        const receiptOperands = (
            candidate: Candidate | null,
            fitted: ProbeBlock[],
            input: ReceiptInput,
            origin: number | null
        ) => {
            const nearbyFrame = runtime.onsetFrame ?? input.start.frame;
            const nearbyIndex = blocks.findIndex((block) => block.frame + block.clock.length > nearbyFrame);
            const nearbyStart = nearbyIndex < 0 ? Math.max(0, blocks.length - 3) : Math.max(0, nearbyIndex - 1);
            let neighborBlocks = blocks.slice(nearbyStart, nearbyStart + 4);
            if (candidate !== null) {
                neighborBlocks = blocks.slice(candidate.block - 1, candidate.block + 3);
            }
            const neighbors = neighborBlocks.map(({ frame, clock, selected }) => ({ frame, clock, selected }));
            const fitPcm = fitted.map(({ frame, clock, selected }) => ({ frame, clock, selected }));
            const independentOrigin = candidate === null ? null : candidate.date - input.firstExpected;
            const original = expectedRanges(fitted, input.source, origin, 'frame', 256);
            const independent = expectedRanges(fitted, input.source, independentOrigin, 'native', 0);
            return {
                neighbors,
                fitted: fitPcm,
                expectedFit: original.ranges,
                expectedFitComplete: original.complete,
                independentExpectedFit: independent.ranges,
                independentExpectedFitComplete: independent.complete,
            };
        };
        const attributionLimitation = (
            supported: boolean,
            candidate: Candidate | null,
            fitEvidence: string,
            match: Candidate | null
        ) => {
            if (starts.length !== 1) {
                return 'unavailable: multiple source starts';
            }
            if (!supported) {
                return 'unavailable: scheduled, offset, or duration-limited source start';
            }
            if (candidate?.continuation === 'disagrees' || fitEvidence === 'disagrees') {
                return 'unavailable: output disagrees with retained source';
            }
            if (candidate?.continuation === 'unavailable' || fitEvidence === 'unavailable') {
                return 'unavailable: independently dated continuation or fit is incomplete';
            }
            if (match === null) {
                return 'unavailable: ambiguous, truncated, interfered, or unadmitted phase';
            }
            return null;
        };
        const admitCandidate = (candidate: Candidate | null, fitEvidence: string) => {
            if (candidate === null || candidate.continuation !== 'agrees') {
                return null;
            }
            if (fitEvidence !== 'not-selected' && fitEvidence !== 'agrees') {
                return null;
            }
            return candidate;
        };

        const buildFailureReceipt = (start: SourceStart, history: OnsetHistory | null) => {
            const supportedStart = supportsAttribution(start);
            const firstExpected = runtime.firstSoundingIndex(start.side);
            const source = runtime.sideBuffer(start.side).getChannelData(0);
            const input = { start, source, firstExpected };
            const onsetFrame = runtime.onsetFrame;
            const origin = onsetFrame === null || firstExpected < 0 ? null : onsetFrame - firstExpected;
            const fitted = origin === null ? [] : blocks.filter((block) => block.frame >= origin + 512).slice(0, 8);
            let result: AuditionFit | null = null;
            if (origin !== null && fitted.length === 8) {
                result = runtime.fitAuditionPcm(fitted, origin, start.frame, source, start.expectedGain);
            }
            const expectedPrefix = firstExpected >= 0 ? Array.from(source.subarray(0, firstExpected + 256)) : [];
            const matches = findOutputCandidates(input, supportedStart);
            const sourceMatches = countSourcePrefixes(input);
            const candidate = matches.length === 1 && sourceMatches === 1 ? matches[0] : null;
            const fitEvidence = assessIndependentFit(candidate, fitted, input);
            const match = admitCandidate(candidate, fitEvidence);
            const onset = correlateOnset(decodeOnsetRows(history), match, start);
            const operands = receiptOperands(candidate, fitted, input, origin);
            const limitation = attributionLimitation(supportedStart, candidate, fitEvidence, match);
            return {
                observation: 'selected output and onset input; source first sound inferred only by a unique PCM match',
                start,
                onsetFrame,
                result,
                reference: runtime.residual(),
                firstExpected,
                expectedPrefix,
                ...operands,
                phase: { tap: runtime.tapPhase, onset: runtime.onsetPhase },
                onset: {
                    threshold: history?.threshold ?? null,
                    correlated: onset.correlated,
                    candidateAlignment: onset.correlated ? 'native' : 'tentative corrected-label proximity',
                    tentativeFrame: onset.tentativeFrame,
                    rows: onset.rows,
                },
                inference: {
                    match,
                    sourceMatches,
                    outputMatches: matches.length,
                    continuation: candidate?.continuation ?? 'unavailable',
                    fitEvidence,
                    firstSound: match?.date ?? null,
                    limitation,
                },
            };
        };
        runtime.failureReceipt = async () => {
            const start = starts.at(-1);
            if (start === undefined || start.side !== 'baseline' || !start.accepted) {
                return null;
            }
            const history = await readOnsetHistory();
            return buildFailureReceipt(start, history);
        };
    });
}
