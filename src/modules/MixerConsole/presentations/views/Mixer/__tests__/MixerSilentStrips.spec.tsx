import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultSoloModeState, defaultTrackState, soloModeStore, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { getTrackPeakLevel } from '#/modules/AudioEngine/useCases';
import { readThemeToken } from '#/styles/testing/themeTokens';

import { stripNameColor } from '../../../../__tests__/stripNamePaint';
import { MixerPanel } from '../../MixerPanel';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackPeakLevel: vi.fn(() => 0),
}));

type TrackInput = Parameters<typeof normalizeTrack>[0];

const showMixer = (inputs: TrackInput[], selectedTrackId: string | null = null): void => {
    act(() => {
        trackStore.set({ tracks: inputs.map((input) => normalizeTrack(input)), selectedTrackId });
    });
    render(
        <TooltipProvider>
            <MixerPanel />
        </TooltipProvider>
    );
};

const strip = (id: string): HTMLElement => screen.getByTestId(`channel-${id}`);

const meters = (id: string): HTMLElement[] => within(strip(id)).queryAllByRole('meter');

const audio = (id: string, extra: Partial<TrackInput> = {}): TrackInput => ({ id, name: id, kind: 'audio', ...extra });

const bus = (id: string, extra: Partial<TrackInput> = {}): TrackInput => ({ id, name: id, kind: 'bus', ...extra });

const vca = (id: string, extra: Partial<TrackInput> = {}): TrackInput => ({ id, name: id, kind: 'vca', ...extra });

beforeEach(() => {
    fillAudioEngineToken();
    vi.mocked(getTrackPeakLevel).mockReturnValue(0);
});

afterEach(() => {
    act(() => {
        trackStore.set(defaultTrackState);
        soloModeStore.set(defaultSoloModeState);
    });
});

describe('mixer strips that are not heard', () => {
    it('says why each strip is not heard, in place of its meter', () => {
        showMixer([
            vca('Drums', { muted: true }),
            audio('led', { vcaGroupId: 'Drums' }),
            audio('muted', { muted: true }),
            audio('other'),
            audio('solo', { soloed: true }),
        ]);

        expect(strip('muted')).toHaveAccessibleDescription('Audio Muted');
        expect(within(strip('muted')).getByText('Muted')).toBeInTheDocument();
        expect(strip('led')).toHaveAccessibleDescription('Audio, Drums VCA muted');
        expect(strip('other')).toHaveAccessibleDescription('Audio Not soloed');
        expect(meters('muted')).toHaveLength(0);
        expect(meters('led')).toHaveLength(0);
        expect(meters('other')).toHaveLength(0);
        expect(strip('solo')).toHaveAccessibleDescription('Audio');
        expect(meters('solo')).toHaveLength(1);
    });

    it('names the mute first, then the VCA mute, over a solo elsewhere', () => {
        showMixer([
            vca('Drums', { muted: true }),
            audio('both', { muted: true, vcaGroupId: 'Drums' }),
            audio('led', { vcaGroupId: 'Drums' }),
            audio('solo', { soloed: true }),
        ]);

        expect(strip('both')).toHaveAccessibleDescription('Audio, Drums Muted');
        expect(strip('led')).toHaveAccessibleDescription('Audio, Drums VCA muted');
    });

    it('leaves the meter on what a solo is heard through and on a solo-safe strip', () => {
        showMixer([
            audio('solo', { soloed: true, outputId: 'fed' }),
            audio('safe', { soloSafe: true }),
            bus('fed', { soloSafe: false }),
            bus('unfed', { soloSafe: false }),
        ]);

        expect(meters('fed')).toHaveLength(1);
        expect(meters('safe')).toHaveLength(1);
        expect(meters('unfed')).toHaveLength(0);
        expect(strip('unfed')).toHaveAccessibleDescription('Bus Not soloed');
    });

    it('follows the solo mode, under which a muted soloed strip is heard', () => {
        showMixer([audio('cue', { muted: true, soloed: true })]);
        expect(strip('cue')).toHaveAccessibleDescription('Audio Muted');

        act(() => soloModeStore.set({ soloMode: 'pfl' }));

        expect(strip('cue')).toHaveAccessibleDescription('Audio');
        expect(meters('cue')).toHaveLength(1);
    });

    it('keeps a latched clip clearable while a word stands in the meter place', async () => {
        vi.mocked(getTrackPeakLevel).mockReturnValue(1.5);
        showMixer([audio('hot', { muted: true })]);
        const mark = await within(strip('hot')).findByRole('button', { name: 'Clear clipping on hot' });
        vi.mocked(getTrackPeakLevel).mockReturnValue(0);

        fireEvent.click(mark);

        expect(mark).not.toBeInTheDocument();
        expect(within(strip('hot')).getByText('Muted')).toBeInTheDocument();
    });

    it('gives Master and a VCA strip no word', () => {
        showMixer([
            vca('Drums', { muted: true }),
            { id: 'master', name: 'Master', kind: 'master', muted: true },
        ]);

        expect(within(strip('Drums')).queryByText('Muted')).toBeNull();
        expect(within(screen.getByTestId('channel-master')).queryByText('Muted')).toBeNull();
        expect(within(screen.getByTestId('channel-master')).getAllByRole('meter')).toHaveLength(2);
    });

    it.each(['dark', 'light'] as const)('steps the name of a silent strip back in the %s theme', (theme) => {
        showMixer([audio('quiet', { muted: true }), audio('picked', { muted: true })], 'picked');

        expect(stripNameColor(theme, within(strip('quiet')).getByText('quiet'))).toBe(
            readThemeToken(theme, '--color-text-tertiary')
        );
        expect(stripNameColor(theme, within(strip('picked')).getByText('picked'))).toBe(
            readThemeToken(theme, '--color-text-secondary')
        );
    });
});
