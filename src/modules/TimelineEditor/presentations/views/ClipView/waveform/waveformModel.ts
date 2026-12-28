import { STRETCH_MODES, getStretchModeInfo } from '#/modules/Arrangement/useCases';

export type WaveformWarpState = {
    enabled: boolean;
    markers: { id: string; originalBeat: number; warpedBeat: number }[];
    stretchMode: 'repitch' | 'phase-vocoder' | 'wsola';
    originalTempo: number | null;
};

export type WaveformMenuPosition = { x: number; y: number };
export type WaveformMenu = WaveformMenuPosition | null;
export type WaveformEditorProps = { clipId: string; audioBufferId?: string };

export const AVAILABLE_STRETCH_MODES: WaveformWarpState['stretchMode'][] = STRETCH_MODES.filter(
    (mode) => getStretchModeInfo(mode).available
);
