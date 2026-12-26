import {
    musicalContentBindingIsCurrent,
    resolveMusicalContentReadScope,
    type captureMusicalContentBinding,
} from '#/modules/Project/useCases';

import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { type ToolCallResult } from '../transformers/toolCallParser';

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ReadWindow = ReturnType<typeof resolveMusicalContentReadScope>[number];

type PageState = { offset: number; total: number | undefined };

function matchesReadCall(call: ToolCallResult, window: ReadWindow, cursor: string | undefined): boolean {
    if (call.name !== 'project.query' || call.arguments.type !== 'musical-content' || !record(call.arguments.filters)) {
        return false;
    }
    const filters = call.arguments.filters;
    return (
        filters.stableId === window.clipId &&
        filters.startBeat === window.startBeat &&
        filters.endBeat === window.endBeat &&
        (record(call.arguments.page) ? call.arguments.page.cursor : undefined) === cursor
    );
}

function unchangedMusicalReceiptData(raw: ApplicationToolReceipt, admitted: ApplicationToolReceipt) {
    if (
        raw.status !== 'success' ||
        admitted.status !== 'success' ||
        JSON.stringify(raw) !== JSON.stringify(admitted) ||
        admitted.warnings.length > 0 ||
        !record(admitted.data) ||
        admitted.data.queryType !== 'musical-content'
    ) {
        return null;
    }
    return admitted.data;
}

function pageContinuationFits(state: PageState, total: number, itemCount: number, next: string | null): boolean {
    const end = state.offset + itemCount;
    if ((state.total !== undefined && state.total !== total) || end > total) {
        return false;
    }
    if (next === null) {
        return end === total;
    }
    return itemCount > 0;
}

function admittedPage(raw: ApplicationToolReceipt, admitted: ApplicationToolReceipt, state: PageState) {
    const data = unchangedMusicalReceiptData(raw, admitted);
    if (data === null) {
        return null;
    }
    const { items, page, nextCursor: next } = data;
    if (
        !record(page) ||
        page.offset !== state.offset ||
        typeof page.total !== 'number' ||
        !Array.isArray(items) ||
        (next !== null && typeof next !== 'string')
    ) {
        return null;
    }
    const total = page.total;
    if (!pageContinuationFits(state, total, items.length, next)) {
        return null;
    }
    return { items, next, total };
}

function matchesSelectedOwner(item: Record<string, unknown>, owner: ReadWindow['owners'][number]): boolean {
    return (
        item.viewId === owner.viewId &&
        item.ownerClipId === owner.ownerClipId &&
        item.noteId === owner.storedNoteId &&
        (item.takeId ?? undefined) === owner.takeId &&
        (owner.occurrenceIndex === undefined || item.occurrenceIndex === owner.occurrenceIndex)
    );
}

function selectedOwners(items: unknown[], window: ReadWindow, found: Set<string>): void {
    for (const item of items) {
        if (!record(item) || item.kind !== 'note' || item.selected !== true) {
            continue;
        }
        for (const owner of window.owners) {
            if (matchesSelectedOwner(item, owner)) {
                found.add(owner.viewId);
            }
        }
    }
}

export type MusicalReadProof = {
    binding: ReturnType<typeof captureMusicalContentBinding>;
    windows: ReadWindow[];
    authorityId?: string;
};

type ClipReadProgress = {
    windows: ReadWindow[];
    index: number;
    cursor: string | undefined;
    offset: number;
    total: number | undefined;
    found: Set<string>;
};

function advanceClipProgress(
    progress: ClipReadProgress,
    call: ToolCallResult,
    raw: ApplicationToolReceipt,
    admitted: ApplicationToolReceipt
): void {
    const window = progress.windows[progress.index];
    if (!window || !matchesReadCall(call, window, progress.cursor)) {
        return;
    }
    const page = admittedPage(raw, admitted, { offset: progress.offset, total: progress.total });
    if (page === null) {
        return;
    }
    const { items, next } = page;
    progress.total = page.total;
    selectedOwners(items, window, progress.found);
    progress.offset += items.length;
    if (next !== null) {
        progress.cursor = next;
        return;
    }
    if (progress.found.size !== window.owners.length) {
        return;
    }
    progress.index += 1;
    progress.cursor = undefined;
    progress.offset = 0;
    progress.total = undefined;
    progress.found = new Set<string>();
}

/**
 * Passively tracks complete admitted `project.query({ type: 'musical-content', ... })` reads per
 * clip without requiring an upfront creative-interpretation intake turn.
 */
export function createPassiveMusicalReadTracker(binding: ReturnType<typeof captureMusicalContentBinding>) {
    const byClipId = new Map<string, ClipReadProgress>();
    let attempted = false;

    function getOrCreateClipProgress(clipId: string): ClipReadProgress | null {
        const existing = byClipId.get(clipId);
        if (existing !== undefined) {
            return existing;
        }
        try {
            const windows = resolveMusicalContentReadScope(binding, [clipId]);
            if (windows.length === 0) {
                return null;
            }
            const progress: ClipReadProgress = {
                windows,
                index: 0,
                cursor: undefined,
                offset: 0,
                total: undefined,
                found: new Set<string>(),
            };
            byClipId.set(clipId, progress);
            return progress;
        } catch {
            return null;
        }
    }

    return {
        isStale(): boolean {
            return attempted && !musicalContentBindingIsCurrent(binding);
        },
        completed(): MusicalReadProof | undefined {
            if (!musicalContentBindingIsCurrent(binding)) {
                return undefined;
            }
            const completedWindows: ReadWindow[] = [];
            for (const progress of byClipId.values()) {
                if (progress.index === progress.windows.length) {
                    completedWindows.push(...progress.windows);
                }
            }
            if (completedWindows.length === 0) {
                return undefined;
            }
            return structuredClone({ binding, windows: completedWindows });
        },
        admit(call: ToolCallResult, raw: ApplicationToolReceipt, admitted: ApplicationToolReceipt): void {
            if (call.name !== 'project.query' || call.arguments.type !== 'musical-content') {
                return;
            }
            attempted = true;
            if (!record(call.arguments.filters) || typeof call.arguments.filters.stableId !== 'string') {
                return;
            }
            const progress = getOrCreateClipProgress(call.arguments.filters.stableId);
            if (progress !== null) {
                advanceClipProgress(progress, call, raw, admitted);
            }
        },
    };
}
