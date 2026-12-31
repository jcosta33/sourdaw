import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultSoloModeState, defaultTrackState, soloModeStore, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { getTrackPeakLevel } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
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

const sendsTo = (busId: string, level = 0.5) => [{ busId, level, preFader: false }];

const sendLane = (trackId: string, busId: string) => ({
    id: `${trackId}-${busId}`,
    trackId,
    parameterId: `send:${busId}`,
    parameterName: 'Send',
    points: [
        { beat: 0, value: 0, curve: 'linear' as const, tension: 0 },
        { beat: 4, value: 0.6, curve: 'linear' as const, tension: 0 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
});

const PRINTED_FREEZE = { status: 'frozen' as const, frozenBufferId: 'printed' };

/** A folder that hosts its pads' outputs, so it owns a strip that solo can open. */
const kit = (id: string, extra: Partial<TrackInput> = {}): TrackInput => ({
    id,
    name: id,
    kind: 'folder',
    devices: [{ id: `${id}-toaster`, name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
    ...extra,
});

const pad = (id: string, extra: Partial<TrackInput> = {}): TrackInput => ({
    id,
    name: id,
    kind: 'midi',
    parentId: 'kit',
    ...extra,
});

beforeEach(() => {
    fillAudioEngineToken();
    // A strip row's click selects its track, which emits through the arrangement bus.
    setArrangementEventBus({ emit: () => Promise.resolve() });
    vi.mocked(getTrackPeakLevel).mockReturnValue(0);
});

afterEach(() => {
    act(() => {
        trackStore.set(defaultTrackState);
        soloModeStore.set(defaultSoloModeState);
        automationStore.set({ lanes: [] });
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

    it.each(['sip', 'pfl'] as const)('keeps the meter on a track that sends into a soloed bus in %s', (soloMode) => {
        act(() => soloModeStore.set({ soloMode }));

        showMixer([bus('verb', { soloed: true }), audio('sender', { sends: sendsTo('verb') }), audio('other')]);

        expect(meters('sender')).toHaveLength(1);
        expect(strip('sender')).toHaveAccessibleDescription('Audio');
        expect(strip('other')).toHaveAccessibleDescription('Audio Not soloed');
    });

    it('keeps the meters along a chain that ends in a send into a soloed bus', () => {
        showMixer([
            bus('verb', { soloed: true }),
            bus('drums', { soloSafe: false, sends: sendsTo('verb') }),
            audio('kick', { outputId: 'drums' }),
            bus('idle', { soloSafe: false }),
        ]);

        expect(meters('drums')).toHaveLength(1);
        expect(meters('kick')).toHaveLength(1);
        expect(strip('drums')).toHaveAccessibleDescription('Bus');
        expect(strip('kick')).toHaveAccessibleDescription('Audio');
        expect(strip('idle')).toHaveAccessibleDescription('Bus Not soloed');
    });

    it('still says a muted track is muted though it sends into a soloed bus', () => {
        showMixer([bus('verb', { soloed: true }), audio('hushed', { muted: true, sends: sendsTo('verb') })]);

        expect(strip('hushed')).toHaveAccessibleDescription('Audio Muted');
        expect(meters('hushed')).toHaveLength(0);
    });

    it.each([
        { soloed: 'kit', description: 'MIDI' },
        { soloed: 'kit-pad', description: 'MIDI Not soloed' },
    ])('reads a pad that outputs past its kit as "$description" while $soloed is soloed', (scenario) => {
        const tracks = [kit('kit'), pad('kit-pad', { outputId: 'kit' }), pad('past-pad', { outputId: 'master' })];

        showMixer(tracks.map((track) => ({ ...track, soloed: track.id === scenario.soloed })));

        expect(strip('past-pad')).toHaveAccessibleDescription(scenario.description);
    });

    it('reads a track whose only way into the solo is a closed send as "Not soloed"', () => {
        showMixer([bus('verb', { soloed: true }), audio('shut', { sends: sendsTo('verb', 0) })]);

        expect(strip('shut')).toHaveAccessibleDescription('Audio Not soloed');
        expect(meters('shut')).toHaveLength(0);
    });

    it('gives the meter back once automation can open the closed send', () => {
        showMixer([bus('verb', { soloed: true }), audio('ridden', { sends: sendsTo('verb', 0) })]);
        expect(strip('ridden')).toHaveAccessibleDescription('Audio Not soloed');

        act(() => automationStore.set({ lanes: [sendLane('ridden', 'verb')] }));

        expect(strip('ridden')).toHaveAccessibleDescription('Audio');
        expect(meters('ridden')).toHaveLength(1);
    });

    it('reads a track as "Not soloed" when the bus it feeds has its send into the solo closed', () => {
        showMixer([
            bus('verb', { soloed: true }),
            bus('drums', { sends: sendsTo('verb', 0) }),
            audio('kick', { outputId: 'drums' }),
        ]);

        expect(strip('kick')).toHaveAccessibleDescription('Audio Not soloed');
        expect(meters('kick')).toHaveLength(0);
    });

    it('reads a pad whose notes solo withholds as "Not soloed" though it sends into the soloed bus', () => {
        showMixer([
            bus('verb', { soloed: true }),
            kit('kit'),
            pad('snare', { outputId: 'kit', sends: sendsTo('verb') }),
        ]);

        expect(strip('snare')).toHaveAccessibleDescription('MIDI Not soloed');
        expect(meters('snare')).toHaveLength(0);
    });

    it('reads the pads as "Not soloed" when only their kit sends into the soloed bus', () => {
        showMixer([
            bus('verb', { soloed: true }),
            kit('kit', { sends: sendsTo('verb') }),
            pad('kick', { outputId: 'kit' }),
            pad('snare', { outputId: 'kit' }),
        ]);

        expect(strip('kick')).toHaveAccessibleDescription('MIDI Not soloed');
        expect(strip('snare')).toHaveAccessibleDescription('MIDI Not soloed');
    });

    it('reads a bus that only withheld pads feed as "Not soloed", and keeps the meter of one that more feeds', () => {
        showMixer([
            bus('verb', { soloed: true }),
            bus('pads-only', { soloSafe: false, sends: sendsTo('verb') }),
            bus('mixed', { soloSafe: false, sends: sendsTo('verb') }),
            kit('kit'),
            pad('kick', { outputId: 'pads-only' }),
            pad('snare', { outputId: 'mixed' }),
            audio('loop', { outputId: 'mixed' }),
        ]);

        expect(strip('pads-only')).toHaveAccessibleDescription('Bus Not soloed');
        expect(strip('mixed')).toHaveAccessibleDescription('Bus');
        expect(meters('mixed')).toHaveLength(1);
    });

    it('keeps the meter on a frozen pad, whose printed audio solo does not withhold', () => {
        showMixer([
            bus('verb', { soloed: true }),
            kit('kit'),
            pad('snare', { outputId: 'kit', sends: sendsTo('verb'), freezeState: PRINTED_FREEZE }),
        ]);

        expect(strip('snare')).toHaveAccessibleDescription('MIDI');
        expect(meters('snare')).toHaveLength(1);
    });

    it('reads a frozen pad that outputs past its soloed kit as "Not soloed"', () => {
        const pastPad = pad('past-pad', { outputId: 'master', freezeState: PRINTED_FREEZE });

        showMixer([kit('kit', { soloed: true }), pastPad]);

        expect(strip('past-pad')).toHaveAccessibleDescription('MIDI Not soloed');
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
        showMixer([vca('Drums', { muted: true }), { id: 'master', name: 'Master', kind: 'master', muted: true }]);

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
