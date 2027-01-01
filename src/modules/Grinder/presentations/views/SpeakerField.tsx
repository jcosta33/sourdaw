import { type PointerEvent, type ReactElement, useEffect, useRef, useState } from 'react';

import { Row } from '#/components/layout';

import { type GrinderPatch } from '../../models/GrinderPatch';
import { beginMicDrag } from '../../useCases/grinderParamBridge/beginMicDrag';

type Drag = { pointerId: number; gesture: NonNullable<ReturnType<typeof beginMicDrag>> };
type Position = { positionX: number; positionY: number };

function coordinates(event: PointerEvent<HTMLElement>): Position | undefined {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
        return undefined;
    }
    return {
        positionX: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        positionY: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
}

function useSpeakerDrag(deviceId: string, patch: GrinderPatch) {
    const activeRef = useRef<Drag | undefined>(undefined);
    const [preview, setPreview] = useState<{ mic: 1 | 2; position: Position }>();
    useEffect(
        () => () => {
            activeRef.current?.gesture.restore();
            activeRef.current = undefined;
        },
        []
    );

    function start(event: PointerEvent<HTMLElement>) {
        if (activeRef.current || event.button !== 0) {
            return;
        }
        const second = patch.mic2.enabled && event.target instanceof Element && event.target.closest('[data-mic="2"]');
        const gesture = beginMicDrag(deviceId, second ? 2 : 1, second ? patch.mic2 : patch.mic1);
        if (!gesture) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        activeRef.current = { pointerId: event.pointerId, gesture };
    }
    function move(event: PointerEvent<HTMLElement>) {
        const drag = activeRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        const position = coordinates(event);
        if (!position) {
            return;
        }
        drag.gesture.preview(position);
        setPreview({ mic: drag.gesture.mic, position });
    }
    function end(event: PointerEvent<HTMLElement>) {
        const drag = activeRef.current;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        activeRef.current = undefined;
        setPreview(undefined);
        const position = coordinates(event);
        if (event.type === 'pointerup' && position && (drag.gesture.mic === 1 || patch.mic2.enabled)) {
            // A final axis back at its starting value is a command no-op.
            drag.gesture.preview(position);
            void drag.gesture.commit(position);
        } else {
            drag.gesture.restore();
        }
    }
    return { preview, start, move, end };
}

export const SpeakerField = ({ deviceId, patch }: { deviceId: string; patch: GrinderPatch }): ReactElement => {
    const { preview, start, move, end } = useSpeakerDrag(deviceId, patch);
    const mic1 = preview?.mic === 1 ? preview.position : patch.mic1;
    const mic2 = preview?.mic === 2 ? preview.position : patch.mic2;

    return (
        <Row
            justify="center"
            className="relative touch-none h-[180px] w-full overflow-hidden rounded-[20px] border border-white/8 bg-[radial-gradient(circle_at_50%_42%,rgba(111,177,198,0.18),transparent_34%),radial-gradient(circle_at_50%_50%,rgba(229,168,75,0.14),transparent_54%),linear-gradient(180deg,rgba(255,255,255,0.03),rgba(255,255,255,0.01))]"
            aria-label="Speaker field preview"
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
        >
            <div className="absolute inset-[14%] rounded-full border border-white/8" />
            <div className="absolute inset-[24%] rounded-full border border-white/12" />
            <div className="absolute inset-[36%] rounded-full border border-[var(--color-accent-amber)]/30" />
            <Row
                justify="center"
                className="absolute size-5 -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full border border-[var(--color-accent-cyan)]/60 bg-[var(--color-accent-cyan)]/18 shadow-[0_0_24px_rgba(111,177,198,0.25)]"
                style={{ left: `${mic1.positionX * 100}%`, top: `${mic1.positionY * 100}%` }}
            >
                <span className="text-dense font-semibold text-[var(--color-cyan-on-shade)]">1</span>
            </Row>
            {patch.mic2.enabled ? (
                <Row
                    justify="center"
                    className="absolute size-5 -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full border border-[var(--color-accent-peach)]/60 bg-[var(--color-accent-peach)]/18"
                    style={{ left: `${mic2.positionX * 100}%`, top: `${mic2.positionY * 100}%` }}
                    data-mic="2"
                >
                    <span className="text-dense font-semibold text-[var(--color-peach-on-shade)]">2</span>
                </Row>
            ) : null}
        </Row>
    );
};
