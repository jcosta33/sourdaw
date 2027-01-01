import { type LoopSlot, type LoopSlotState } from '../../stores/loopStationStore';

type LoopSlotRing = 'solid' | 'dashed' | 'thin' | 'none';
type LoopSlotSecondLine = 'progress' | 'position' | 'length' | 'none';
/** How strongly the disc draws the loop's own sound: at full while it is heard, quieter while it is not. */
type LoopSlotSound = 'playing' | 'stopped' | 'none';

type LoopSlotStateLook = {
    word: string;
    tint: 'record' | 'playing' | 'none';
    /** The disc stops the slot rather than playing it. */
    stops: boolean;
    ring: LoopSlotRing;
    sound: LoopSlotSound;
    /** The record key finishes what is running rather than starting something. */
    finishes: boolean;
    recordKeyDisabled: boolean;
    secondLine: LoopSlotSecondLine;
};

const STATE_LOOKS: Record<LoopSlotState, LoopSlotStateLook> = {
    empty: {
        word: 'Empty',
        tint: 'none',
        stops: false,
        ring: 'none',
        sound: 'none',
        finishes: false,
        recordKeyDisabled: false,
        secondLine: 'none',
    },
    waiting: {
        word: 'Waiting',
        tint: 'none',
        stops: true,
        ring: 'dashed',
        sound: 'none',
        finishes: true,
        recordKeyDisabled: false,
        secondLine: 'none',
    },
    queuedRecord: {
        word: 'Record queued',
        tint: 'none',
        stops: true,
        ring: 'dashed',
        sound: 'none',
        finishes: false,
        recordKeyDisabled: true,
        secondLine: 'none',
    },
    recording: {
        word: 'Recording',
        tint: 'record',
        stops: true,
        ring: 'solid',
        sound: 'none',
        finishes: true,
        recordKeyDisabled: false,
        secondLine: 'position',
    },
    queuedFinish: {
        word: 'Finish queued',
        tint: 'record',
        stops: true,
        ring: 'solid',
        sound: 'none',
        finishes: true,
        recordKeyDisabled: true,
        secondLine: 'none',
    },
    finishing: {
        word: 'Finishing',
        tint: 'record',
        stops: true,
        ring: 'solid',
        sound: 'none',
        finishes: true,
        recordKeyDisabled: true,
        secondLine: 'none',
    },
    ready: {
        word: 'Ready',
        tint: 'none',
        stops: false,
        ring: 'none',
        sound: 'stopped',
        finishes: false,
        recordKeyDisabled: true,
        secondLine: 'length',
    },
    overdubbing: {
        word: 'Dubbing',
        tint: 'record',
        stops: true,
        ring: 'thin',
        sound: 'playing',
        finishes: true,
        recordKeyDisabled: false,
        secondLine: 'position',
    },
    playing: {
        word: 'Playing',
        tint: 'playing',
        stops: true,
        ring: 'none',
        sound: 'playing',
        finishes: false,
        recordKeyDisabled: false,
        secondLine: 'progress',
    },
    stopped: {
        word: 'Stopped',
        tint: 'none',
        stops: false,
        ring: 'none',
        sound: 'stopped',
        finishes: false,
        recordKeyDisabled: false,
        secondLine: 'length',
    },
};

/** Where a cell puts focus when something holding it leaves the cell. */
export type CellFocusTarget = 'more' | 'cell';

export type CaptureAvailability = 'ready' | 'unarmed' | 'notAudio';

export type LoopSlotCellDescription = {
    word: string;
    tint: LoopSlotStateLook['tint'];
    disc: {
        action: 'play' | 'stop';
        disabled: boolean;
        ring: LoopSlotRing;
        sound: LoopSlotSound;
        /** A hand goes round with the loop. */
        turns: boolean;
    };
    recordKey: { word: 'Finish' | 'Record' | 'Overdub'; disabled: boolean; disabledReason: string | null };
    canUndo: boolean;
    hasMore: boolean;
    /** The disc plays this slot, yet it can still be stopped, so the More menu offers that. */
    menuOffersStop: boolean;
    secondLine: LoopSlotSecondLine;
    thirdLine: string;
};

function isUndoDisabled(slot: LoopSlot): boolean {
    return (
        slot.overdubHistory === 'pending' ||
        slot.overdubHistory === 'redo' ||
        slot.layers.length === 0 ||
        (slot.layers.at(-1)?.mixedOverdub === true && slot.overdubHistory !== 'undo')
    );
}

function recordKeyWord(look: LoopSlotStateLook, layerCount: number): 'Finish' | 'Record' | 'Overdub' {
    if (look.finishes) {
        return 'Finish';
    }
    return layerCount > 0 ? 'Overdub' : 'Record';
}

function describeThirdLine(state: LoopSlotState, layerCount: number): string {
    if (layerCount > 0) {
        return layerCount === 1 ? '1 layer' : `${layerCount} layers`;
    }
    return state === 'recording' ? 'First pass' : '';
}

function resolveRecordDisabledReason(captureAvailability: CaptureAvailability): string | null {
    switch (captureAvailability) {
        case 'ready':
            return null;
        case 'unarmed':
            return 'Arm the track to record';
        case 'notAudio':
            return 'Loops record from audio tracks';
    }
}

/** What a slot's cell shows: its words, its keys and which of them can be used. */
export function describeLoopSlotCell(
    slot: LoopSlot,
    captureAvailability: CaptureAvailability = 'ready'
): LoopSlotCellDescription {
    const look = STATE_LOOKS[slot.state];
    const layerCount = slot.layers.length;
    const discDisabled = !look.stops && layerCount === 0;
    // Only a first capture is blocked here. An overdub key stays pressable, and the press says why it cannot start.
    const canOfferFirstCapture = !look.finishes && !look.recordKeyDisabled && layerCount === 0;
    const reason = resolveRecordDisabledReason(captureAvailability);
    const disabledReason = canOfferFirstCapture ? reason : null;
    const isFirstPassPosition = look.secondLine === 'position' && layerCount === 0;

    return {
        word: look.word,
        tint: look.tint,
        disc: {
            action: look.stops ? 'stop' : 'play',
            disabled: discDisabled,
            ring: look.ring,
            sound: look.sound,
            turns: slot.state === 'playing',
        },
        recordKey: {
            word: recordKeyWord(look, layerCount),
            disabled: look.recordKeyDisabled || disabledReason !== null,
            disabledReason,
        },
        canUndo: !isUndoDisabled(slot),
        hasMore: slot.state !== 'empty',
        menuOffersStop: slot.state === 'ready',
        secondLine: isFirstPassPosition ? 'none' : look.secondLine,
        thirdLine: describeThirdLine(slot.state, layerCount),
    };
}
