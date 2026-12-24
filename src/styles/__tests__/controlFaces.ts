/**
 * The surface utilities that are control faces: each carries one known label or pointer, not every text
 * level. An entry says what is measured on it, so that a face cannot be listed without being measured.
 */

import { createElement, type ReactElement } from 'react';

import { LatchButton } from '#/components/daw/LatchButton';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';

import {
    conicSurfaces,
    faceLabelColor,
    gradientSurfaces,
    litKeySurface,
    pointerColor,
    sliderCapLine,
    type Painted,
    type Surface,
} from '../testing/controlSurfaces';
import { type Theme } from '../testing/themeTokens';

type ControlFace = {
    readonly utility: string;
    readonly element: () => ReactElement;
    readonly surfaces: (theme: Theme, face: Element) => Surface[];
    readonly foreground: (theme: Theme, face: Element, container: HTMLElement) => Painted | undefined;
    readonly minimum: 3 | 4.5;
};

const primaryButton = (): ReactElement => createElement(Button, { variant: 'primary' }, 'Play');

export const CONTROL_FACES: readonly ControlFace[] = [
    {
        utility: 'daw-key-on',
        element: () => createElement(LatchButton, { active: true }, 'On'),
        surfaces: (theme) => [litKeySurface(theme)],
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-hover',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-hover'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-brass-pressed',
        element: primaryButton,
        surfaces: (theme) => gradientSurfaces(theme, 'daw-brass-pressed'),
        foreground: faceLabelColor,
        minimum: 4.5,
    },
    {
        utility: 'daw-cap',
        element: () => createElement(Slider, { 'aria-label': 'Level', defaultValue: [50] }),
        surfaces: (theme) => gradientSurfaces(theme, 'daw-cap'),
        foreground: (theme, face) => sliderCapLine(theme, face),
        minimum: 3,
    },
    {
        utility: 'daw-knob-cap',
        element: () => createElement(RotaryKnob, { value: 50, onChange: () => undefined, label: 'Gain' }),
        surfaces: (theme) => conicSurfaces(theme, 'daw-knob-cap'),
        foreground: (theme, _face, container) => pointerColor(theme, container),
        minimum: 3,
    },
];
