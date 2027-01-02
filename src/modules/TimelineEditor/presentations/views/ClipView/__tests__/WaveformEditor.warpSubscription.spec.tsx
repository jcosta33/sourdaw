import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    __resetWarpStatesForTest,
    addWarpMarker,
    type Clip,
    setWarpState,
    type Track,
    trackStore,
} from '#/modules/Arrangement/stores';

import { WaveformEditor } from '../WaveformEditor';

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: () => <div data-testid="slider" />,
}));

vi.mock('#/components/ui/disabled-feature-wrapper', () => ({
    DisabledFeatureWrapper: ({ children }: { children: (disabled: boolean) => React.ReactNode }) => (
        <>{children(false)}</>
    ),
}));

vi.mock('#/components/daw/DawControlStrip', () => ({
    DawControlStrip: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('#/components/layout', () => ({
    Row: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Stack: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    relinkClipAudioSource: vi.fn(),
    replaceClipAudioBuffer: vi.fn(),
    enableWarp: vi.fn(),
    disableWarp: vi.fn(),
    setStretchMode: vi.fn(),
    getStretchModeInfo: () => ({ name: 'Repitch', available: true, description: '' }),
    STRETCH_MODES: ['repitch'],
    removeWarpMarker: vi.fn(),
    commitWarpMarkerBeatDrag: vi.fn(() => Promise.resolve()),
    addManualWarpMarker: vi.fn(),
    getClipEndLimit: () => null,
}));

vi.mock('#/modules/AiGeneration/useCases', () => ({
    handleAiDenoiseClip: vi.fn(),
}));

vi.mock('#/modules/AudioAnalysis/useCases', () => ({
    audioToMidi: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    decodeAudioFile: vi.fn(),
    discardDecodedAudioFile: vi.fn(),
    getCachedAudioBuffer: vi.fn(() => null),
    getCachedAudioBufferWaveformPeaks: vi.fn(() => null),
}));

vi.mock('#/modules/Transport/useCases', () => ({
    formatBarBeatTick: () => '1.1',
    beatAtSecondsFromAnchor: () => 0,
    projectAudioClipFadeSchedule: () => ({ initialGain: 1, events: [] }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/modules/Project/useCases', () => ({
    captureArrangementMediaAuthority: vi.fn(() => ({ isCurrent: () => true, dispose: () => undefined })),
    verifyAudioBufferReferences: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => false,
}));

describe('WaveformEditor warp store subscription', () => {
    beforeEach(() => {
        __resetWarpStatesForTest();
        trackStore.set({
            tracks: [],
            selectedTrackId: null,
            ghostClips: [],
        });
        setWarpState('clip-a', {
            enabled: true,
            markers: [],
            stretchMode: 'repitch',
            originalTempo: null,
        });
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
            configurable: true,
            value: () =>
                new Proxy(
                    { measureText: () => ({ width: 0 }) },
                    {
                        get: (target, property) => {
                            if (property === 'measureText') {
                                return target.measureText;
                            }
                            return vi.fn();
                        },
                    }
                ),
        });
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 400 });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 120 });
    });

    afterEach(() => {
        __resetWarpStatesForTest();
        trackStore.set({
            tracks: [],
            selectedTrackId: null,
            ghostClips: [],
        });
    });

    it('shows a marker added for the open clip by an external write without a clip switch', () => {
        render(<WaveformEditor clipId="clip-a" audioBufferId="buf-a" />);

        expect(screen.getByText('0 markers')).toBeTruthy();

        act(() => {
            addWarpMarker('clip-a', 1, 1.25);
        });

        expect(screen.getByText('1 marker')).toBeTruthy();
    });

    it('paints again for a write to its clip and not for a write to another track', () => {
        const clip: Clip = {
            id: 'clip-a',
            trackId: 'track-a',
            name: 'Clip',
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000',
            locked: false,
            muted: false,
        };
        const audioTrack = (id: string, name: string, clips: Clip[]): Track => ({
            id,
            name,
            kind: 'audio',
            muted: false,
            soloed: false,
            armed: false,
            gain: 1,
            pan: 0,
            color: '#ff0000',
            clips,
            devices: [],
            midiFx: [],
            sends: [],
            frozen: false,
            freezeState: { status: 'unfrozen' },
            parentId: null,
            collapsed: false,
            inputMonitoring: 'auto',
            hidden: false,
            disabled: false,
            height: 100,
            outputId: 'master',
            automationMode: 'read',
            groupId: null,
            soloSafe: false,
            notes: '',
            inputId: null,
            activeAlternativeId: 'alt-1',
            alternatives: [],
            vcaGroupId: null,
            midiOutputTrackId: null,
            followChordTrack: false,
        });
        const edited = audioTrack('track-a', 'Edited', [clip]);
        const other = audioTrack('track-b', 'Other', []);
        const storeTracks = (tracks: Track[]) =>
            act(() => {
                trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
            });
        storeTracks([edited, other]);
        render(<WaveformEditor clipId="clip-a" audioBufferId="buf-a" />);
        const paint = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');

        storeTracks([edited, { ...other, gain: 0.5 }]);
        expect(paint).not.toHaveBeenCalled();

        storeTracks([{ ...edited, clips: [{ ...clip, gain: 0.5 }] }, other]);
        expect(paint).toHaveBeenCalled();
        paint.mockRestore();
    });
});
