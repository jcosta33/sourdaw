import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';

import { setFillActive } from '../../../useCases/setFillActive';

function useFillHold(deviceId: string) {
    const pointerIds = useRef(new Set<number>());
    const keys = useRef(new Set<string>());
    const activeRef = useRef(false);
    const [active, setActive] = useState(false);

    useEffect(() => {
        const heldPointers = pointerIds.current;
        const heldKeys = keys.current;
        function releaseAll(): void {
            if (heldPointers.size === 0 && heldKeys.size === 0) {
                return;
            }
            heldPointers.clear();
            heldKeys.clear();
            activeRef.current = false;
            setFillActive(deviceId, false);
        }

        function handleBlur(): void {
            releaseAll();
            setActive(false);
        }

        window.addEventListener('blur', handleBlur);
        return () => {
            window.removeEventListener('blur', handleBlur);
            releaseAll();
        };
    }, [deviceId]);

    function updateActive(): void {
        const next = pointerIds.current.size > 0 || keys.current.size > 0;
        if (next !== activeRef.current) {
            activeRef.current = next;
            setFillActive(deviceId, next);
            setActive(next);
        }
    }

    function releaseAll(): void {
        pointerIds.current.clear();
        keys.current.clear();
        updateActive();
    }

    return { pointerIds, keys, active, updateActive, releaseAll };
}

export function FillHoldButton({ deviceId }: { deviceId: string }): ReactElement {
    const { pointerIds, keys, active, updateActive, releaseAll } = useFillHold(deviceId);

    return (
        <Button
            type="button"
            size="panel"
            aria-pressed={active}
            onPointerDown={(event) => {
                if (event.button !== 0) {
                    return;
                }
                event.currentTarget.setPointerCapture(event.pointerId);
                pointerIds.current.add(event.pointerId);
                updateActive();
            }}
            onPointerUp={(event) => {
                pointerIds.current.delete(event.pointerId);
                updateActive();
            }}
            onPointerCancel={(event) => {
                pointerIds.current.delete(event.pointerId);
                updateActive();
            }}
            onLostPointerCapture={(event) => {
                pointerIds.current.delete(event.pointerId);
                updateActive();
            }}
            onKeyDown={(event) => {
                if (event.key !== ' ' && event.key !== 'Enter') {
                    return;
                }
                event.preventDefault();
                keys.current.add(event.key);
                updateActive();
            }}
            onKeyUp={(event) => {
                if (keys.current.delete(event.key)) {
                    event.preventDefault();
                    updateActive();
                }
            }}
            onBlur={releaseAll}
        >
            Hold Fill
        </Button>
    );
}
