/** A drag with Ctrl or Cmd held moves the level a tenth as far as a plain one. */
const FINE_SHARE = 0.1;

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

/** Where a fine drag started, and how far a pixel of it moves the level. */
export type CrustFineDrag = { startX: number; startValue: number; dbPerPx: number };

type Press = { pointerId: number; released: boolean; fine: CrustFineDrag | null };
type Gesture = { token: string | number; value: number; cancel: () => void };

export function fineDrag(startX: number, startValue: number, travelPx: number, range: CrustFaderRange): CrustFineDrag {
    return { startX, startValue, dbPerPx: (FINE_SHARE * (range.max - range.min)) / travelPx };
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
        press(pointerId: number, fine: CrustFineDrag | null): void {
            press = { pointerId, released: false, fine };
        },
        moveFine(pointerId: number, clientX: number, range: CrustFaderRange, writer: CrustFaderWriter): void {
            if (!press?.fine || press.released || press.pointerId !== pointerId) {
                return;
            }
            const { startX, startValue, dbPerPx } = press.fine;
            const value = steppedValue(startValue + (clientX - startX) * dbPerPx, range);
            if (value !== (live?.value ?? startValue)) {
                preview(value, writer);
            }
        },
        release(pointerId: number, writer: CrustFaderWriter): void {
            if (press?.pointerId !== pointerId) {
                return;
            }
            press.released = true;
            // The slider commits its own drags. A fine drag is committed here.
            if (press.fine && live !== null) {
                commit(live.value, writer);
            }
        },
        /** A pointer cancelled, or its capture lost, with no release before it. */
        loseSliding(pointerId: number): void {
            if (press?.pointerId === pointerId && !press.released) {
                cancel();
            }
        },
    };
}
