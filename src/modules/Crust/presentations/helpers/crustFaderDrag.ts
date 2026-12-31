/** The share of the pointer's travel a drag moves the level by: the whole of it, or a tenth with Ctrl or Cmd. */
export const PLAIN_DRAG_SHARE = 1;
export const FINE_DRAG_SHARE = 0.1;

export type CrustFaderRange = { min: number; max: number; step: number };

export type CrustFaderWriter = {
    /** Opens the gesture, before its first preview, and returns what it is known by. */
    acquire: () => string | number;
    /** False once a change was refused or the value changed from elsewhere. */
    isCurrent: (token: string | number) => boolean;
    set: (value: number, transient: boolean) => void;
    /** Puts the level back and ends the gesture without a write. */
    cancel: () => void;
};

/** Where a drag that moves the level from where it stood started, and how far a pixel of it moves it. */
export type CrustRelativeDrag = { startX: number; startValue: number; dbPerPx: number };

type Press = { pointerId: number; ended: boolean; relative: CrustRelativeDrag | null };
type Gesture = { token: string | number; value: number; cancel: () => void };

export function relativeDrag(
    start: { x: number; value: number },
    travelPx: number,
    range: CrustFaderRange,
    share: number
): CrustRelativeDrag {
    return { startX: start.x, startValue: start.value, dbPerPx: (share * (range.max - range.min)) / travelPx };
}

function steppedValue(value: number, { min, max, step }: CrustFaderRange): number {
    const stepped = Number((Math.round(value / step) * step).toFixed(1));
    return Math.min(max, Math.max(min, stepped));
}

/**
 * The life of a fader's gestures: one drag or key step previews while it moves and writes once when it ends.
 * One that is taken away instead of released writes nothing, whatever the slider reports afterwards, until the
 * next press or key.
 */
export function createCrustFaderDrag() {
    let live: Gesture | null = null;
    let cancelled = false;
    let press: Press | null = null;

    /** A new press or key. A gesture still open stays open, and ends when the slider settles it. */
    function restart(): void {
        cancelled = false;
    }

    function cancel(): void {
        // A press still down is over even with nothing written yet, or a later movement of it would write.
        if (press !== null && !press.ended) {
            press.ended = true;
            cancelled = true;
        }
        const gesture = live;
        if (gesture === null) {
            return;
        }
        live = null;
        cancelled = true;
        gesture.cancel();
    }

    function preview(value: number, writer: CrustFaderWriter): void {
        if (cancelled) {
            return;
        }
        if (live !== null && !writer.isCurrent(live.token)) {
            cancel();
            return;
        }
        const token = live?.token ?? writer.acquire();
        // A new gesture is refused while an earlier write is still applying, and that write has to be left alone.
        if (live === null && !writer.isCurrent(token)) {
            return;
        }
        live = { token, value, cancel: writer.cancel };
        writer.set(value, true);
    }

    function commit(value: number, writer: CrustFaderWriter): void {
        if (live === null) {
            return;
        }
        if (!writer.isCurrent(live.token)) {
            cancel();
            return;
        }
        live = null;
        writer.set(value, false);
    }

    return {
        restart,
        preview,
        commit,
        cancel,
        press(pointerId: number, relative: CrustRelativeDrag | null): void {
            press = { pointerId, ended: false, relative };
        },
        moveRelative(pointerId: number, clientX: number, range: CrustFaderRange, writer: CrustFaderWriter): void {
            if (!press?.relative || press.ended || press.pointerId !== pointerId) {
                return;
            }
            const { startX, startValue, dbPerPx } = press.relative;
            const value = steppedValue(startValue + (clientX - startX) * dbPerPx, range);
            // A stored level can lie between steps, and a pointer that has not travelled must not move it onto one.
            if (value !== (live?.value ?? steppedValue(startValue, range))) {
                preview(value, writer);
            }
        },
        release(pointerId: number, writer: CrustFaderWriter): void {
            if (press?.pointerId !== pointerId) {
                return;
            }
            press.ended = true;
            // The slider commits its own drags. A relative drag is committed here.
            if (press.relative && live !== null) {
                commit(live.value, writer);
            }
        },
        /** A pointer cancelled, or its capture lost, with no release before it. */
        loseSliding(pointerId: number): void {
            if (press?.pointerId === pointerId && !press.ended) {
                cancel();
            }
        },
    };
}
