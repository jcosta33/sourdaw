import { type Dispatch, type RefObject, type SetStateAction, useLayoutEffect, useRef } from 'react';

import { invalidateDdspPhraseIfSourceChanged } from '#/modules/BrowserAi/useCases';

import { type RenderResult } from './clipMidiAiModel';

export type StillOwnsPanelInput = {
    signal: AbortSignal;
    launchClipId: string;
};

export type DdspLaunch = {
    controller: AbortController;
    sourceFingerprint: string;
};

type ClipMidiAiOwnershipOptions = {
    clipId: string;
    currentDdspSourceFingerprint: string;
    setDdspResult: Dispatch<SetStateAction<RenderResult | null>>;
    setIsRenderingDdsp: Dispatch<SetStateAction<boolean>>;
};

export type ClipMidiAiOwnership = {
    renderedClipIdRef: RefObject<string>;
    variationsLaunchRef: RefObject<AbortController | null>;
    ddspLaunchRef: RefObject<DdspLaunch | null>;
    ttsLaunchRef: RefObject<AbortController | null>;
    svsLaunchRef: RefObject<AbortController | null>;
    stillOwnsPanel: (input: StillOwnsPanelInput) => boolean;
    stillOwnsDdspLaunch: (launch: DdspLaunch, launchClipId: string) => boolean;
};

export const useClipMidiAiOwnership = (options: ClipMidiAiOwnershipOptions): ClipMidiAiOwnership => {
    const { clipId, currentDdspSourceFingerprint, setDdspResult, setIsRenderingDdsp } = options;
    const renderedClipIdRef = useRef(clipId);
    const variationsLaunchRef = useRef<AbortController | null>(null);
    const ddspLaunchRef = useRef<DdspLaunch | null>(null);
    const ttsLaunchRef = useRef<AbortController | null>(null);
    const svsLaunchRef = useRef<AbortController | null>(null);

    useLayoutEffect(
        () => () => {
            const activeDdspLaunch = ddspLaunchRef.current;
            ddspLaunchRef.current = null;
            activeDdspLaunch?.controller.abort();
        },
        [clipId]
    );

    const committedDdspSourceRef = useRef({
        clipId,
        fingerprint: currentDdspSourceFingerprint,
    });

    useLayoutEffect(() => {
        const previous = committedDdspSourceRef.current;
        committedDdspSourceRef.current = { clipId, fingerprint: currentDdspSourceFingerprint };
        const sourceChanged = previous.clipId === clipId && previous.fingerprint !== currentDdspSourceFingerprint;
        const invalidated = invalidateDdspPhraseIfSourceChanged(clipId, currentDdspSourceFingerprint);
        if (sourceChanged) {
            const activeLaunch = ddspLaunchRef.current;
            if (activeLaunch !== null) {
                ddspLaunchRef.current = null;
                activeLaunch.controller.abort();
                setIsRenderingDdsp(false);
            }
        }
        if (sourceChanged || invalidated) {
            setDdspResult(null);
        }
    }, [clipId, currentDdspSourceFingerprint, setDdspResult, setIsRenderingDdsp]);

    const stillOwnsPanel = ({ signal, launchClipId }: StillOwnsPanelInput): boolean => {
        if (signal.aborted) {
            return false;
        }
        return renderedClipIdRef.current === launchClipId;
    };

    const stillOwnsDdspLaunch = (launch: DdspLaunch, launchClipId: string): boolean => {
        return (
            ddspLaunchRef.current === launch &&
            committedDdspSourceRef.current.fingerprint === launch.sourceFingerprint &&
            stillOwnsPanel({ signal: launch.controller.signal, launchClipId })
        );
    };

    return {
        renderedClipIdRef,
        variationsLaunchRef,
        ddspLaunchRef,
        ttsLaunchRef,
        svsLaunchRef,
        stillOwnsPanel,
        stillOwnsDdspLaunch,
    };
};
