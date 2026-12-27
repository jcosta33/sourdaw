import { type MouseEvent as ReactMouseEvent, useRef } from 'react';

type LanePress = { kind: 'blocked' } | { kind: 'lane'; beat: number };

type UseLaneAltClickOptions = {
    isFromPortal: (event: { target: EventTarget; currentTarget: Element }) => boolean;
    readBeatAt: (row: HTMLElement, clientX: number) => number;
    onAddRegionAtBeat: (beat: number) => void;
};

type UseLaneAltClickResult = {
    recordMouseDownCapture: (event: ReactMouseEvent<HTMLDivElement>) => void;
    recordMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
    handleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
};

const isFreeSpaceTarget = (target: EventTarget): boolean =>
    target instanceof Element && !target.closest('[data-region-id]') && !target.closest('[data-layer-controls]');

export const useLaneAltClick = ({
    isFromPortal,
    readBeatAt,
    onAddRegionAtBeat,
}: UseLaneAltClickOptions): UseLaneAltClickResult => {
    const pressRef = useRef<LanePress | null>(null);

    const recordMouseDownCapture = (event: ReactMouseEvent<HTMLDivElement>): void => {
        if (isFromPortal(event)) {
            return;
        }
        pressRef.current = { kind: 'blocked' };
    };

    const recordMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
        if (isFromPortal(event) || event.button !== 0 || !event.altKey || !isFreeSpaceTarget(event.target)) {
            return;
        }
        pressRef.current = { kind: 'lane', beat: readBeatAt(event.currentTarget, event.clientX) };
    };

    const handleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
        if (isFromPortal(event)) {
            return;
        }
        const press = pressRef.current;
        pressRef.current = null;
        if (event.button !== 0 || !event.altKey) {
            return;
        }
        if (press?.kind === 'blocked') {
            return;
        }
        if (press?.kind === 'lane') {
            onAddRegionAtBeat(press.beat);
            return;
        }
        if (!isFreeSpaceTarget(event.target)) {
            return;
        }
        onAddRegionAtBeat(readBeatAt(event.currentTarget, event.clientX));
    };

    return { recordMouseDownCapture, recordMouseDown, handleClick };
};
