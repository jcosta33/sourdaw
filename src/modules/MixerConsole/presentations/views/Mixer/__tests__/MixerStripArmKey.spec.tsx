import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { MixerPanel } from '../../MixerPanel';

const mocks = vi.hoisted(() => ({ executeUserAppAction: vi.fn() }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.unmock('#/components/ui/tooltip');

type TrackInput = Parameters<typeof normalizeTrack>[0];

type Width = typeof defaultWorkspaceState.channelStripWidth;

const TRACKS: TrackInput[] = [
    { id: 'audio', name: 'audio', kind: 'audio' },
    { id: 'armed', name: 'armed', kind: 'midi', armed: true, gain: 1 },
    { id: 'bus', name: 'bus', kind: 'bus' },
    { id: 'armed-bus', name: 'armed-bus', kind: 'bus', armed: true },
    { id: 'vca', name: 'vca', kind: 'vca' },
    { id: 'master', name: 'Master', kind: 'master' },
];

const showMixer = (width: Width, inputs: TrackInput[] = TRACKS): void => {
    act(() => {
        workspaceStore.set({ ...defaultWorkspaceState, channelStripWidth: width });
        trackStore.set({ tracks: inputs.map((input) => normalizeTrack(input)), selectedTrackId: null });
    });
    render(
        <TooltipProvider delayDuration={0}>
            <MixerPanel />
        </TooltipProvider>
    );
};

const strip = (id: string): HTMLElement => screen.getByTestId(`channel-${id}`);

const armKeys = (id: string): (string | null)[] =>
    within(strip(id))
        .queryAllByRole('button', { name: /^(Arm|Disarm)$/ })
        .map((key) => key.getAttribute('aria-label'));

const armKey = (id: string, name: 'Arm' | 'Disarm'): HTMLElement => within(strip(id)).getByRole('button', { name });

const armAction = (trackId: string, armed: boolean) => ({ type: 'armTrack', payload: { trackId, armed } });

beforeEach(() => {
    fillAudioEngineToken();
    mocks.executeUserAppAction.mockReset();
});

afterEach(() => {
    act(() => {
        trackStore.set(defaultTrackState);
        workspaceStore.set(defaultWorkspaceState);
    });
});

describe('the Arm key by strip width', () => {
    it.each([
        { width: 'narrow', idle: ['Arm'] },
        { width: 'normal', idle: [] },
        { width: 'wide', idle: ['Arm'] },
    ] as const)('gives each strip at most one key on a $width strip', ({ width, idle }) => {
        showMixer(width);

        expect(armKeys('audio')).toEqual(idle);
        expect(armKeys('armed')).toEqual(['Disarm']);
        expect(armKeys('bus')).toEqual([]);
        expect(armKeys('armed-bus')).toEqual(['Disarm']);
        expect(armKeys('vca')).toEqual([]);
        expect(armKeys('master')).toEqual([]);
    });

    it.each([
        { width: 'narrow', rows: 1 },
        { width: 'normal', rows: 0 },
        { width: 'wide', rows: 0 },
    ] as const)('keeps $rows Arm rows on every $width strip, so all faders are one length', ({ width, rows }) => {
        showMixer(width);

        const counted = TRACKS.map((track) => strip(String(track.id)).querySelectorAll('.mixer-arm-row').length);

        expect(counted).toEqual(TRACKS.map(() => rows));
    });

    it('stands after M and S on a wide strip', () => {
        showMixer('wide');

        const row = armKey('audio', 'Arm').parentElement;

        expect(Array.from(row?.children ?? []).map((key) => key.getAttribute('aria-label'))).toEqual([
            'Mute',
            'Solo',
            'Arm',
        ]);
    });

    it.each(['narrow', 'wide'] as const)('arms and disarms from a %s strip without selecting it', (width) => {
        showMixer(width);

        fireEvent.click(armKey('audio', 'Arm'));
        fireEvent.click(armKey('armed', 'Disarm'));

        expect(mocks.executeUserAppAction.mock.calls).toEqual([
            [armAction('audio', true)],
            [armAction('armed', false)],
        ]);
        expect(trackStore.value?.selectedTrackId).toBeNull();
    });

    it.each(['narrow', 'wide'] as const)('keeps the focus on a key that stays on a %s strip', (width) => {
        showMixer(width);
        const key = armKey('armed', 'Disarm');
        key.focus();

        fireEvent.click(key);

        expect(key).toHaveFocus();
    });

    it.each(['narrow', 'normal', 'wide'] as const)(
        'hands the focus to the strip when disarming removes the key of a %s bus',
        (width) => {
            showMixer(width);
            const key = armKey('armed-bus', 'Disarm');
            key.focus();

            fireEvent.click(key);

            expect(strip('armed-bus')).toHaveFocus();
            expect(mocks.executeUserAppAction).toHaveBeenCalledWith(armAction('armed-bus', false));
        }
    );

    it('hands the focus to the strip when a short dock draws the key only while armed', () => {
        showMixer('narrow');
        const key = armKey('armed', 'Disarm');
        // What the short dock's container rule sets on the key.
        key.style.setProperty('--mixer-arm-left-out', '1');
        key.focus();

        fireEvent.click(key);

        expect(strip('armed')).toHaveFocus();
    });

    it.each([
        { opened: 'by keyboard focus', open: (key: HTMLElement) => act(() => key.focus()) },
        { opened: 'by pointer', open: (key: HTMLElement) => fireEvent.pointerMove(key, { pointerType: 'mouse' }) },
    ])('says the level in the tooltip of a narrow armed key, opened $opened', async ({ open }) => {
        showMixer('narrow');

        open(armKey('armed', 'Disarm'));

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Disarm, gain 0.0 dB');
    });

    it.each([
        { state: 'a narrow strip', width: 'narrow', armed: false, seen: [true, false] },
        { state: 'a narrow armed strip', width: 'narrow', armed: true, seen: [true, false] },
        { state: 'a normal armed strip', width: 'normal', armed: true, seen: [false, false] },
        { state: 'a wide strip', width: 'wide', armed: false, seen: [true, true] },
        { state: 'a wide armed strip', width: 'wide', armed: true, seen: [true, true] },
    ] as const)('draws the marks that fit on $state', ({ width, armed, seen }) => {
        showMixer(width, [
            { id: 'marked', name: 'marked', kind: 'audio', armed, soloSafe: true, inputMonitoring: 'on' },
        ]);

        const marks = [
            within(strip('marked')).getByRole('img', { name: 'Solo safe' }),
            within(strip('marked')).getByRole('img', { name: 'Input monitoring on' }),
        ];

        expect(marks.map((mark) => !mark.classList.contains('sr-only'))).toEqual(seen);
    });
});
