import { type playAudioBufferPreview } from '#/modules/AudioEngine/useCases';

export type AudioPreviewIntent = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['intent']>;
export type PresetReadyOutcome = { status: 'ready' } | { status: 'failed'; error: unknown };
export type PreviewTerminal = {
    phase: 'pending' | 'cleanup-current' | 'cleanup-retired' | 'settled' | 'revoked';
    message: string;
};
export type PresetTerminal = PreviewTerminal & { readyOutcome: Promise<PresetReadyOutcome> };
export type PreviewRequest = {
    phase: 'admitting' | 'active' | 'settled';
    owner: Owner | null;
    terminal: PreviewTerminal | null;
    library: boolean;
};
export type Owner = {
    request: PreviewRequest;
    intent: AudioPreviewIntent;
    stop: () => void;
    setGain?: (gain: number) => void;
    playheadSeconds?: () => number | null;
};

export function createOwner(request: PreviewRequest, original: Owner['intent']): Owner {
    let released = false;
    return {
        request,
        intent: {
            ...original,
            release: () => {
                if (released) {
                    return;
                }
                released = true;
                original.release();
            },
        },
        stop: () => undefined,
    };
}

export function observePresetReady(intent: Owner['intent']): Promise<PresetReadyOutcome> {
    return (intent.ready ?? Promise.resolve()).then(
        (): PresetReadyOutcome => ({ status: 'ready' }),
        (error: unknown): PresetReadyOutcome => ({ status: 'failed', error })
    );
}

export function releaseRequest(request: PreviewRequest, preserveTerminal = false): void {
    request.phase = 'settled';
    if (request.terminal && !preserveTerminal) {
        request.terminal.phase = 'revoked';
    }
    try {
        request.owner?.stop();
    } finally {
        request.owner?.intent.release();
    }
}
