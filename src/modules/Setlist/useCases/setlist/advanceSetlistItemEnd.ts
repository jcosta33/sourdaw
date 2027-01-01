import { logger } from '#/infra/logger/appLogger';
import { playheadPositionRef, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { secondsBetweenBeats, stopPlayback } from '#/modules/Transport/useCases';

import {
    DEFAULT_SETLIST_ITEM_END_STATE,
    setlistItemEndStore,
    type SetlistItemEndState,
} from '../../stores/setlistItemEndStore';
import { setlistStore, type SetlistItem, type SetlistState } from '../../stores/setlistStore';

import { decideSetlistItemEnd } from './decideSetlistItemEnd';
import { nextItem } from './nextItem';

type PendingGap = {
    endedItemId: string;
    autoAdvance: boolean;
    delayMs: number;
};

type TransportSnapshot = NonNullable<typeof transportStore.value>;
type TempoChanges = Parameters<typeof secondsBetweenBeats>[0];

type LoopBlockInput = {
    transport: Pick<TransportSnapshot, 'isLooping' | 'loopStart' | 'loopEnd' | 'tempo'>;
    tempoChanges: TempoChanges;
    effectiveStartBeat: number;
    currentBeat: number;
    estimatedDuration: number;
};

type ItemEndActionInput = {
    transport: TransportSnapshot;
    setlist: SetlistState;
    currentItem: SetlistItem;
    currentBeat: number;
};

let startBeat: number | null = null;
let armedItemId: string | null = null;
let wasPlaying = false;
let itemEndConsumed = false;
let stopDispatched = false;
let lastPlayingBeat: number | null = null;
let pendingAdvanceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingGap: PendingGap | null = null;
let frozenGap: PendingGap | null = null;

function hasActiveGap(): boolean {
    return pendingGap !== null || frozenGap !== null;
}

function clearPendingAdvanceTimer(): void {
    if (pendingAdvanceTimer === null) {
        return;
    }
    clearTimeout(pendingAdvanceTimer);
    pendingAdvanceTimer = null;
}

function cancelActiveGap(): void {
    pendingGap = null;
    frozenGap = null;
    clearPendingAdvanceTimer();
}

function clearArm(): void {
    startBeat = null;
    armedItemId = null;
    itemEndConsumed = false;
    stopDispatched = false;
    lastPlayingBeat = null;
    cancelActiveGap();
}

function armItemStart(currentBeat: number, itemId: string): void {
    startBeat = currentBeat;
    armedItemId = itemId;
    itemEndConsumed = false;
    stopDispatched = false;
    cancelActiveGap();
}

function publishItemEndState(next: SetlistItemEndState): void {
    const current = setlistItemEndStore.value;
    if (
        current !== null &&
        current.itemId === next.itemId &&
        current.endPassed === next.endPassed &&
        current.blockedByLoop === next.blockedByLoop
    ) {
        return;
    }
    setlistItemEndStore.set(next);
}

function isItemEndBlockedByLoop({
    transport,
    tempoChanges,
    effectiveStartBeat,
    currentBeat,
    estimatedDuration,
}: LoopBlockInput): boolean {
    if (estimatedDuration <= 0 || !transport.isLooping || transport.loopEnd <= transport.loopStart) {
        return false;
    }
    if (effectiveStartBeat >= transport.loopEnd || currentBeat >= transport.loopEnd) {
        return false;
    }
    const reachableStartBeat = Math.min(effectiveStartBeat, transport.loopStart);
    const maxUninterruptedSeconds = secondsBetweenBeats(
        tempoChanges,
        reachableStartBeat,
        transport.loopEnd,
        transport.tempo
    );
    return maxUninterruptedSeconds <= estimatedDuration;
}

function syncItemEndState(
    transport: TransportSnapshot,
    currentItem: SetlistItem | undefined,
    currentBeat: number
): void {
    if (currentItem === undefined) {
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }
    const isArmedCurrent = armedItemId === currentItem.id;
    const endPassed = isArmedCurrent && itemEndConsumed;
    const effectiveStartBeat = isArmedCurrent && startBeat !== null ? startBeat : currentBeat;
    const blockedByLoop = isItemEndBlockedByLoop({
        transport,
        tempoChanges: tempoMapStore.value?.changes ?? [],
        effectiveStartBeat,
        currentBeat,
        estimatedDuration: currentItem.estimatedDuration,
    });
    publishItemEndState({ itemId: currentItem.id, endPassed, blockedByLoop });
}

function releaseConsumedEndIfReopened(
    transport: TransportSnapshot,
    currentItem: SetlistItem,
    currentBeat: number
): void {
    if (
        !itemEndConsumed ||
        hasActiveGap() ||
        stopDispatched ||
        startBeat === null ||
        currentItem.estimatedDuration <= 0
    ) {
        return;
    }
    const elapsedSeconds = secondsBetweenBeats(
        tempoMapStore.value?.changes ?? [],
        startBeat,
        currentBeat,
        transport.tempo
    );
    if (elapsedSeconds < currentItem.estimatedDuration) {
        itemEndConsumed = false;
    }
}

function reArmCurrentItem(currentBeat: number): void {
    const latest = setlistStore.value;
    const item = latest?.items[latest.currentIndex];
    if (!latest || item === undefined) {
        clearArm();
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }
    armItemStart(currentBeat, item.id);
    const transport = transportStore.value;
    if (transport) {
        syncItemEndState(transport, item, currentBeat);
        return;
    }
    publishItemEndState({ itemId: item.id, endPassed: false, blockedByLoop: false });
}

function scheduleAdvanceAfterGap(gap: PendingGap): void {
    pendingGap = gap;
    pendingAdvanceTimer = setTimeout(() => {
        pendingAdvanceTimer = null;
        const scheduled = pendingGap;
        pendingGap = null;
        if (scheduled === null) {
            return;
        }
        const latest = setlistStore.value;
        if (!latest || !scheduled.autoAdvance || !latest.autoAdvance) {
            return;
        }
        const currentItem = latest.items[latest.currentIndex];
        if (currentItem === undefined || currentItem.id !== scheduled.endedItemId) {
            // Another item became current before the gap ended; avoid leaving the consumed arm stuck on it.
            reArmCurrentItem(playheadPositionRef.current);
            return;
        }
        void nextItem().catch((error: unknown) => {
            logger.error(new Error('Automatic Setlist advance failed', { cause: error }));
        });
    }, gap.delayMs);
}

function shouldClearParkedArm(currentItem: SetlistItem | undefined, currentBeat: number): boolean {
    if (stopDispatched) {
        return true;
    }
    if (lastPlayingBeat !== null && currentBeat !== lastPlayingBeat) {
        return true;
    }
    return armedItemId !== null && currentItem?.id !== armedItemId;
}

function shouldReArmAtBeat(currentBeat: number, currentItemId: string): boolean {
    if (startBeat === null || armedItemId !== currentItemId) {
        return true;
    }
    return currentBeat < startBeat && (!itemEndConsumed || (!hasActiveGap() && !stopDispatched));
}

function handleParkedTransport(transport: TransportSnapshot, currentBeat: number): void {
    wasPlaying = false;
    // Stop/pause during a gap must not advance after the delay.
    if (pendingAdvanceTimer !== null && pendingGap !== null) {
        frozenGap = pendingGap;
        clearPendingAdvanceTimer();
        // Keep itemEndConsumed so wrap-during-gap protection survives pause.
    } else {
        clearPendingAdvanceTimer();
    }
    const setlist = setlistStore.value;
    const currentItem = setlist?.items[setlist.currentIndex];
    if (setlist !== null && !setlist.autoAdvance) {
        cancelActiveGap();
    }
    if (shouldClearParkedArm(currentItem, currentBeat)) {
        clearArm();
    }
    if (currentItem !== undefined && armedItemId === currentItem.id) {
        releaseConsumedEndIfReopened(transport, currentItem, currentBeat);
    }
    syncItemEndState(transport, currentItem, currentBeat);
}

function handlePlayingResume(
    transport: TransportSnapshot,
    setlist: SetlistState,
    currentItem: SetlistItem | undefined,
    currentBeat: number
): void {
    wasPlaying = true;
    lastPlayingBeat = currentBeat;
    if (currentItem === undefined) {
        clearArm();
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }
    if (!setlist.autoAdvance) {
        cancelActiveGap();
    }
    if (frozenGap !== null) {
        if (frozenGap.endedItemId === currentItem.id && armedItemId === currentItem.id) {
            const gap = frozenGap;
            frozenGap = null;
            scheduleAdvanceAfterGap(gap);
            syncItemEndState(transport, currentItem, currentBeat);
            return;
        }
        cancelActiveGap();
    }
    if (shouldReArmAtBeat(currentBeat, currentItem.id)) {
        armItemStart(currentBeat, currentItem.id);
    } else {
        releaseConsumedEndIfReopened(transport, currentItem, currentBeat);
    }
    syncItemEndState(transport, currentItem, currentBeat);
}

function triggerItemEndAction({ transport, setlist, currentItem, currentBeat }: ItemEndActionInput): void {
    itemEndConsumed = true;

    const outcome = decideSetlistItemEnd({
        estimatedDuration: currentItem.estimatedDuration,
        autoStop: currentItem.autoStop,
        gapSeconds: currentItem.gapSeconds,
        autoAdvance: setlist.autoAdvance,
        isLast: setlist.currentIndex + 1 >= setlist.items.length,
        endPassed: false,
        blockedByLoop: false,
    });

    switch (outcome.kind) {
        case 'stop':
            stopDispatched = true;
            void stopPlayback();
            break;
        case 'advance':
            scheduleAdvanceAfterGap({
                endedItemId: currentItem.id,
                autoAdvance: setlist.autoAdvance,
                delayMs: outcome.gapSeconds * 1000,
            });
            break;
        case 'play-on':
        case 'past-end':
        case 'loops':
            break;
    }

    syncItemEndState(transport, currentItem, currentBeat);
}

function handlePlayingTick(
    transport: TransportSnapshot,
    setlist: SetlistState,
    currentItem: SetlistItem,
    currentBeat: number
): void {
    if (!setlist.autoAdvance) {
        cancelActiveGap();
    }

    if (shouldReArmAtBeat(currentBeat, currentItem.id)) {
        armItemStart(currentBeat, currentItem.id);
        syncItemEndState(transport, currentItem, currentBeat);
        return;
    }

    // Wrap-during-gap or wrap after a dispatched stop keeps the consumed arm intact.
    if (startBeat !== null && currentBeat < startBeat) {
        syncItemEndState(transport, currentItem, currentBeat);
        return;
    }

    if (itemEndConsumed) {
        releaseConsumedEndIfReopened(transport, currentItem, currentBeat);
        syncItemEndState(transport, currentItem, currentBeat);
        return;
    }

    if (startBeat === null || currentItem.estimatedDuration <= 0) {
        syncItemEndState(transport, currentItem, currentBeat);
        return;
    }

    const elapsedSeconds = secondsBetweenBeats(
        tempoMapStore.value?.changes ?? [],
        startBeat,
        currentBeat,
        transport.tempo
    );

    if (elapsedSeconds < currentItem.estimatedDuration) {
        syncItemEndState(transport, currentItem, currentBeat);
        return;
    }

    triggerItemEndAction({ transport, setlist, currentItem, currentBeat });
}

export function advanceSetlistItemEnd(): void {
    const transport = transportStore.value;
    if (!transport) {
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }

    const currentBeat = playheadPositionRef.current;

    if (!transport.isPlaying) {
        handleParkedTransport(transport, currentBeat);
        return;
    }

    const setlist = setlistStore.value;
    if (!setlist) {
        clearArm();
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }

    const currentItem = setlist.items[setlist.currentIndex];

    if (!wasPlaying) {
        handlePlayingResume(transport, setlist, currentItem, currentBeat);
        return;
    }

    lastPlayingBeat = currentBeat;

    if (currentItem === undefined) {
        clearArm();
        publishItemEndState(DEFAULT_SETLIST_ITEM_END_STATE);
        return;
    }

    handlePlayingTick(transport, setlist, currentItem, currentBeat);
}
