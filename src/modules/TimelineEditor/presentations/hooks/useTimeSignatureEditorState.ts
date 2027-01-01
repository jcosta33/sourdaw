import { useRef, useState } from 'react';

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
const VALID_TIME_SIGNATURE_DENOMINATORS = [2, 4, 8, 16];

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

export const useTimeSignatureEditorState = (input: UseTimeSignatureEditorStateInput) => {
    const [editingTimeSig, setEditingTimeSig] = useState(false);
    const [timeSigEditTarget, setTimeSigEditTarget] = useState<TimeSigEditTarget | null>(null);
    // Leaving the popover and pressing its readout can both report one edit, and a
    // cancelled edit still blurs as it closes. Only an open edit may write.
    const openEditRef = useRef(false);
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
        openEditRef.current = true;
        setEditingTimeSig(true);
    };

    const commitTimeSig = (): void => {
        if (!openEditRef.current || !input.hasTransportState) {
            return;
        }
        const parsed = parseTimeSigValues(numValue, denValue);
        if (parsed === null) {
            return;
        }
        // Closed before dispatch so the second report of the same close cannot write again.
        openEditRef.current = false;
        dispatchTimeSigCommit(timeSigEditTarget, parsed.num, parsed.den);
        setEditingTimeSig(false);
        setTimeSigEditTarget(null);
    };

    const cancelTimeSigEdit = (): void => {
        openEditRef.current = false;
        setEditingTimeSig(false);
        setTimeSigEditTarget(null);
    };

    return {
        timeSignatureField: input.timeSignatureField,
        hasTransportState: input.hasTransportState,
        timeSigEditTarget,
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
