import { useLayoutEffect, useRef, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { playheadPositionRef, timeSignatureMapStore } from '#/modules/Transport/stores';
import { resolveTimeSignatureFieldState } from '#/modules/Transport/useCases';

type TimeSignatureChangeView = {
    id: string;
    beat: number;
    numerator: number;
    denominator: number;
};

type TimeSignatureMapViewState = {
    changes: TimeSignatureChangeView[];
};

export type TimeSigEditTarget =
    | {
          kind: 'event';
          beat: number;
          initialNumerator: number;
          initialDenominator: number;
          baseNumerator: number;
          baseDenominator: number;
      }
    | {
          kind: 'base';
          initialNumerator: number;
          initialDenominator: number;
          hasBeatZeroOverride: boolean;
      };

const defaultTimeSignatureMapState: TimeSignatureMapViewState = { changes: [] };
const TIME_SIG_PANEL_WIDTH = 14 * 16;
const VIEWPORT_EDGE_GAP = 12;
const VALID_TIME_SIGNATURE_DENOMINATORS = [2, 4, 8, 16];

export function computeFloatingPanelPosition(
    triggerRect: DOMRect,
    panelRect: DOMRect,
    maxPanelWidth: number
): { top: number; left: number } {
    const panelWidth = Math.min(maxPanelWidth, window.innerWidth - VIEWPORT_EDGE_GAP * 2);
    return {
        top: Math.min(
            Math.max(VIEWPORT_EDGE_GAP, triggerRect.bottom + 4),
            Math.max(VIEWPORT_EDGE_GAP, window.innerHeight - panelRect.height - VIEWPORT_EDGE_GAP)
        ),
        left: Math.min(
            Math.max(VIEWPORT_EDGE_GAP, triggerRect.left),
            window.innerWidth - panelWidth - VIEWPORT_EDGE_GAP
        ),
    };
}

export const useTimeSignatureMapState = (): TimeSignatureMapViewState => {
    return useStore<TimeSignatureMapViewState>(timeSignatureMapStore, defaultTimeSignatureMapState);
};

type ActiveMeter = ReturnType<typeof resolveTimeSignatureFieldState>;

type UseTimeSignatureEditorStateInput = {
    isPlaying: boolean;
    playheadPosition: number;
    timeSignatureNumerator: number;
    timeSignatureDenominator: number;
    changes: readonly TimeSignatureChangeView[];
    hasTransportState: boolean;
    timeSignatureField: ActiveMeter;
};

function buildTimeSigEditTarget(activeMeter: ActiveMeter): TimeSigEditTarget {
    if (activeMeter.editTarget === 'event' && activeMeter.changeBeat !== null) {
        return {
            kind: 'event',
            beat: activeMeter.changeBeat,
            initialNumerator: activeMeter.numerator,
            initialDenominator: activeMeter.denominator,
            baseNumerator: activeMeter.baseNumerator,
            baseDenominator: activeMeter.baseDenominator,
        };
    }
    return {
        kind: 'base',
        initialNumerator: activeMeter.numerator,
        initialDenominator: activeMeter.denominator,
        hasBeatZeroOverride: activeMeter.hasBeatZeroOverride,
    };
}

function parseTimeSigValues(numValue: string, denValue: string): { num: number; den: number } | null {
    const trimmedNum = numValue.trim();
    const trimmedDen = denValue.trim();
    if (!/^\d+$/.test(trimmedNum) || !/^\d+$/.test(trimmedDen)) {
        return null;
    }
    const num = Number(trimmedNum);
    const den = Number(trimmedDen);
    if (num < 1 || num > 32 || !VALID_TIME_SIGNATURE_DENOMINATORS.includes(den)) {
        return null;
    }
    return { num, den };
}

function dispatchTimeSigCommit(target: TimeSigEditTarget | null, num: number, den: number): void {
    if (target !== null && num === target.initialNumerator && den === target.initialDenominator) {
        return;
    }
    if (target?.kind === 'event') {
        void executeUserAppAction({
            type: 'addTimeSignatureChange',
            payload: { beat: target.beat, numerator: num, denominator: den },
        });
        return;
    }
    void executeUserAppAction({ type: 'setTimeSignature', payload: { numerator: num, denominator: den } });
}

function useAnchoredFloatingPosition(isOpen: boolean, maxPanelWidth: number) {
    const editorElementRef = useRef<HTMLDivElement | null>(null);
    const panelElementRef = useRef<HTMLDivElement | null>(null);
    const [position, setPosition] = useState({ top: 0, left: 0 });

    const syncPanelPosition = (): void => {
        const triggerRect = editorElementRef.current?.getBoundingClientRect();
        const panelRect = panelElementRef.current?.getBoundingClientRect();
        if (!triggerRect || !panelRect) {
            return;
        }
        setPosition(computeFloatingPanelPosition(triggerRect, panelRect, maxPanelWidth));
    };

    const setEditorElement = (element: HTMLDivElement | null): void => {
        editorElementRef.current = element;
        if (element !== null) {
            syncPanelPosition();
        }
    };

    const setPanelElement = (element: HTMLDivElement | null): void => {
        panelElementRef.current = element;
        if (element !== null) {
            syncPanelPosition();
        }
    };

    useLayoutEffect(() => {
        if (!isOpen) {
            return undefined;
        }
        const updatePanelPosition = (): void => {
            const triggerRect = editorElementRef.current?.getBoundingClientRect();
            const panelRect = panelElementRef.current?.getBoundingClientRect();
            if (!triggerRect || !panelRect) {
                return;
            }
            setPosition(computeFloatingPanelPosition(triggerRect, panelRect, maxPanelWidth));
        };
        window.addEventListener('resize', updatePanelPosition);
        return () => window.removeEventListener('resize', updatePanelPosition);
    }, [isOpen, maxPanelWidth]);

    return { position, setEditorElement, setPanelElement };
}

export const useTimeSignatureEditorState = (input: UseTimeSignatureEditorStateInput) => {
    const [editingTimeSig, setEditingTimeSig] = useState(false);
    const [timeSigEditTarget, setTimeSigEditTarget] = useState<TimeSigEditTarget | null>(null);
    const {
        position: timeSigPanelPosition,
        setEditorElement: setTimeSigEditorElement,
        setPanelElement: setTimeSigPanelElement,
    } = useAnchoredFloatingPosition(editingTimeSig, TIME_SIG_PANEL_WIDTH);
    const [numValue, setNumValue] = useState('');
    const [denValue, setDenValue] = useState('');

    const startTimeSigEdit = (): void => {
        if (!input.hasTransportState) {
            return;
        }
        const playheadBeat = input.isPlaying ? playheadPositionRef.current : input.playheadPosition;
        const activeMeter = resolveTimeSignatureFieldState({
            changes: input.changes,
            beat: playheadBeat,
            defaultNumerator: input.timeSignatureNumerator,
            defaultDenominator: input.timeSignatureDenominator,
        });
        if (activeMeter.isMidBarEvent) {
            return;
        }
        setNumValue(String(activeMeter.numerator));
        setDenValue(String(activeMeter.denominator));
        setTimeSigEditTarget(buildTimeSigEditTarget(activeMeter));
        setEditingTimeSig(true);
    };

    const commitTimeSig = (): void => {
        if (!input.hasTransportState) {
            return;
        }
        const parsed = parseTimeSigValues(numValue, denValue);
        if (parsed === null) {
            return;
        }
        dispatchTimeSigCommit(timeSigEditTarget, parsed.num, parsed.den);
        setEditingTimeSig(false);
        setTimeSigEditTarget(null);
    };

    const cancelTimeSigEdit = (): void => {
        setEditingTimeSig(false);
        setTimeSigEditTarget(null);
    };

    return {
        timeSignatureField: input.timeSignatureField,
        hasTransportState: input.hasTransportState,
        timeSigEditTarget,
        setTimeSigEditorElement,
        setTimeSigPanelElement,
        timeSigPanelPosition,
        editingTimeSig,
        numValue,
        denValue,
        setNumValue,
        setDenValue,
        startTimeSigEdit,
        commitTimeSig,
        cancelTimeSigEdit,
    };
};

export type TimeSignatureControlState = ReturnType<typeof useTimeSignatureEditorState>;
