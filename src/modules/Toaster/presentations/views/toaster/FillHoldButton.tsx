import { type ReactElement, useEffect, useRef, useState } from 'react';

import { setFillActive } from '../../../useCases/setFillActive';

type FillHold =
    | { deviceId: string; source: 'pointer'; pointerId: number }
    | { deviceId: string; source: 'keyboard'; key: string };

type FillHoldButtonProps = { deviceId: string };

function releaseFillHold(hold: { current: FillHold | null }): void {
    const current = hold.current;
    if (!current) {
        return;
    }

    hold.current = null;
    setFillActive(current.deviceId, false);
}

export function FillHoldButton({ deviceId }: FillHoldButtonProps): ReactElement {
    const hold = useRef<FillHold | null>(null);
    const [active, setActive] = useState(false);

    useEffect(() => {
        function release(): void {
            releaseFillHold(hold);
            setActive(false);
        }

        window.addEventListener('blur', release);
        return () => {
            window.removeEventListener('blur', release);
            releaseFillHold(hold);
        };
    }, [deviceId]);

    function start(next: FillHold): void {
        if (hold.current) {
            return;
        }
        hold.current = next;
        setFillActive(deviceId, true);
        setActive(true);
    }

    function release(): void {
        releaseFillHold(hold);
        setActive(false);
    }

    return (
        <button
            type="button"
            aria-pressed={active}
            className="toaster-window rounded px-3 py-2 text-[11px] text-foreground aria-pressed:bg-[var(--color-accent-peach)]/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent-peach)]"
            onPointerDown={(event) => {
                if (event.button !== 0) {
                    return;
                }
                event.currentTarget.setPointerCapture(event.pointerId);
                start({ deviceId, source: 'pointer', pointerId: event.pointerId });
            }}
            onPointerUp={(event) => {
                if (hold.current?.source === 'pointer' && hold.current.pointerId === event.pointerId) {
                    release();
                }
            }}
            onPointerCancel={(event) => {
                if (hold.current?.source === 'pointer' && hold.current.pointerId === event.pointerId) {
                    release();
                }
            }}
            onLostPointerCapture={(event) => {
                if (hold.current?.source === 'pointer' && hold.current.pointerId === event.pointerId) {
                    release();
                }
            }}
            onKeyDown={(event) => {
                if (event.key !== ' ' && event.key !== 'Enter') {
                    return;
                }
                event.preventDefault();
                if (!event.repeat) {
                    start({ deviceId, source: 'keyboard', key: event.key });
                }
            }}
            onKeyUp={(event) => {
                if (hold.current?.source === 'keyboard' && hold.current.key === event.key) {
                    event.preventDefault();
                    release();
                }
            }}
            onBlur={release}
        >
            Hold Fill
        </button>
    );
}
