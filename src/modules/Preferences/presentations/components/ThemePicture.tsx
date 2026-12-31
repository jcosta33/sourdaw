import { type ReactElement } from 'react';

import type { Preferences } from '../../models/Preferences';

type Palette = Record<
    'page' | 'panel' | 'floor' | 'mark' | 'faint' | 'readout' | 'play' | 'cap' | 'line' | 'mix' | 'clipShare',
    string
>;

// The pictures show each theme as it is, whichever one is on, so their colours don't come from the theme tokens.
const DARK: Palette = {
    page: '#000000',
    panel: '#141312',
    floor: '#060505',
    mark: '#8f8a84',
    faint: '#4a4540',
    readout: '#f4c47c',
    play: '#c4783a',
    cap: '#7a4b30',
    line: '#2a2622',
    mix: '#000000',
    clipShare: '48%',
};

const LIGHT: Palette = {
    page: '#bdb8b1',
    panel: '#dedad5',
    floor: '#c6c1ba',
    mark: '#5f5750',
    faint: '#9a938b',
    readout: '#5e3608',
    play: '#bf7030',
    cap: '#a5653f',
    line: '#a8a198',
    mix: '#dedad5',
    clipShare: '42%',
};

type Box = readonly [x: number, y: number, width: number, height: number];

const PANELS: readonly Box[] = [
    [4, 4, 206, 10],
    [4, 16, 206, 14],
    [4, 32, 34, 98],
    [40, 32, 132, 56],
    [40, 90, 132, 40],
    [174, 32, 36, 98],
];

const TRACKS: readonly { colour: string; clips: string }[] = [
    { colour: 'oklch(.62 .19 28)', clips: 'M74 0h64M154 0h14' },
    { colour: 'oklch(.61 .15 45)', clips: 'M90 0h48M162 0h6' },
    { colour: 'oklch(.66 .13 85)', clips: 'M74 0h64M154 0h14' },
    { colour: 'oklch(.67 .11 110)', clips: 'M122 0h16' },
    { colour: 'oklch(.56 .17 350)', clips: 'M90 0h48M162 0h6' },
    { colour: 'oklch(.62 .16 185)', clips: 'M74 0h64M139 0h29' },
    { colour: 'oklch(.59 .14 250)', clips: 'M90 0h48M139 0h29' },
];

const FADER_CAPS: readonly number[] = [98, 101, 104, 102, 106, 103, 99, 108, 101];

const INSPECTOR_CARDS: readonly { y: number; height: number }[] = [
    { y: 48, height: 21 },
    { y: 72, height: 9 },
    { y: 84, height: 9 },
    { y: 96, height: 9 },
];

const Window = ({ palette }: { palette: Palette }): ReactElement => (
    <>
        <rect width={214} height={134} fill={palette.page} />
        {PANELS.map(([x, y, width, height]) => (
            <rect key={`${x} ${y}`} x={x} y={y} width={width} height={height} rx={1.5} fill={palette.panel} />
        ))}
        <path d="M8 9H30M8 38H20M179 38H197" stroke={palette.mark} strokeWidth={2} />
        <path d="M150 9H159M164 9H173M178 9H187M192 9H201M182 23H206" stroke={palette.faint} strokeWidth={2} />
        <path d="M8 23H11M14 23H17M20 23H23M26 23H29" stroke={palette.faint} strokeWidth={2} />
        <rect x={84} y={6.5} width={46} height={5} rx={1} fill={palette.floor} />
        <path d="M90 23H134M58 23H65M78 23H85" stroke={palette.floor} strokeWidth={8} />
        <path d="M66 23H77" stroke={palette.play} strokeWidth={8} />
        <path d="M94 23H108M116 23H128" stroke={palette.readout} strokeWidth={2} />
        {[44, 57, 70, 83, 96, 109].map((y) => (
            <g key={y}>
                <rect x={7} y={y} width={28} height={11} rx={1} fill={palette.floor} />
                <path d={`M10 ${y + 5.5}H22`} stroke={palette.faint} strokeWidth={2} />
            </g>
        ))}
        {TRACKS.map(({ colour, clips }, track) => {
            const y = 38.5 + track * 7;
            const fill = `color-mix(in oklab, ${colour} ${palette.clipShare}, ${palette.mix})`;
            return (
                <g key={colour}>
                    <rect x={44} y={y + 2} width={18} height={1.5} fill={palette.faint} />
                    <rect x={41} y={y} width={1} height={6} fill={fill} />
                    <path d={clips} transform={`translate(0 ${y + 3})`} stroke={fill} strokeWidth={6} />
                    <path d={clips} transform={`translate(0 ${y + 0.4})`} stroke={colour} strokeWidth={0.8} />
                </g>
            );
        })}
        <rect x={124} y={34} width={0.8} height={52} fill={palette.readout} />
        {FADER_CAPS.map((capY, channel) => {
            const x = 47 + channel * 14.4;
            return (
                <g key={x}>
                    <rect x={x} y={95} width={1} height={24} fill={palette.floor} />
                    <rect x={x - 2.5} y={capY} width={6} height={4.5} rx={0.5} fill={palette.cap} />
                    <rect x={x - 3} y={124} width={7} height={1.5} fill={palette.faint} />
                    <rect x={x + 7.2} y={90} width={0.6} height={40} fill={palette.line} />
                </g>
            );
        })}
        {INSPECTOR_CARDS.map(({ y, height }) => (
            <g key={y}>
                <rect x={177} y={y} width={30} height={height} rx={1} fill={palette.floor} />
                <rect x={180} y={y + 3.5} width={14} height={2} fill={palette.faint} />
            </g>
        ))}
    </>
);

/** A small drawing of the app's window in one theme; `system` shows the dark and the light half side by side. */
export const ThemePicture = ({ theme }: { theme: Preferences['theme'] }): ReactElement => (
    <svg viewBox="0 0 214 134" aria-hidden="true" className="block h-auto w-full rounded-[3px]">
        <Window palette={theme === 'light' ? LIGHT : DARK} />
        {theme === 'system' ? (
            <svg x={107} width={107} height={134} viewBox="107 0 107 134">
                <Window palette={LIGHT} />
            </svg>
        ) : null}
    </svg>
);
