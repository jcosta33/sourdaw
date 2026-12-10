import type { Locator } from 'playwright';

import { renderedPlayheadBeat } from './desktopEditorWorkspaceEvidence.ts';

const MAX_READOUT_LENGTH = 96;
const MAX_RETAINED_CHANGES = 8;

type PlayheadRead = {
    rawText: string | null;
    textTruncated: boolean;
    parsedBeat: number | null;
    sentNodeMs: number;
    receivedNodeMs: number;
    rendererMs: number | null;
    documentTimelineMs: number | null;
};

export type PlayheadWaitEvidence = {
    reads: number;
    changeCount: number;
    first: PlayheadRead | null;
    last: PlayheadRead | null;
    changes: PlayheadRead[];
};

export function observePlayheadAdvance(playhead: Locator) {
    const evidence: PlayheadWaitEvidence = { reads: 0, changeCount: 0, first: null, last: null, changes: [] };
    let previousText: string | null = null;

    return {
        evidence,
        async read(): Promise<boolean> {
            const sentNodeMs = performance.now();
            const rendered = await playhead.evaluate((element) => {
                const document = element.ownerDocument;
                const timeline = document.timeline.currentTime;
                return {
                    text: element.textContent,
                    rendererMs: document.defaultView?.performance.now() ?? null,
                    documentTimelineMs: typeof timeline === 'number' ? timeline : null,
                };
            });
            const receivedNodeMs = performance.now();
            const parsedBeat = renderedPlayheadBeat(rendered.text ?? '');
            const rawText = rendered.text?.slice(0, MAX_READOUT_LENGTH) ?? null;
            const sample: PlayheadRead = {
                rawText,
                textTruncated: rawText !== rendered.text,
                parsedBeat,
                sentNodeMs,
                receivedNodeMs,
                rendererMs: rendered.rendererMs,
                documentTimelineMs: rendered.documentTimelineMs,
            };

            if (evidence.last !== null && previousText !== rendered.text) {
                evidence.changeCount++;
                if (evidence.changes.length < MAX_RETAINED_CHANGES) {
                    evidence.changes.push(sample);
                }
            }
            evidence.reads++;
            evidence.first ??= sample;
            evidence.last = sample;
            previousText = rendered.text;
            return (parsedBeat ?? -1) > 0.25;
        },
    };
}
