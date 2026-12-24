/**
 * Which element of each control takes the outline that shows keyboard focus under forced colours, where ring
 * shadows are dropped.
 */

import { type ReactElement } from 'react';

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Button } from '../../ui/button';
import { Slider } from '../../ui/slider';
import { Switch } from '../../ui/switch';
import { DawPluginChip } from '../DawPluginChip';
import { Fader } from '../Fader';
import { LatchButton } from '../LatchButton';
import { MechanicalSwitch } from '../MechanicalSwitch';
import { RotaryKnob } from '../RotaryKnob';

const noop = () => {};

const onTheControl = 'focus-visible:outline-hidden';

// The control, the element that draws its focus, and the class that outlines it.
const controls: [string, () => ReactElement, string, string][] = [
    ['DawPluginChip', () => <DawPluginChip>Edit</DawPluginChip>, 'button', onTheControl],
    ['LatchButton', () => <LatchButton>Loop</LatchButton>, 'button', onTheControl],
    ['primary LatchButton', () => <LatchButton variant="primary">Play</LatchButton>, 'button', onTheControl],
    ['Button', () => <Button>Snap</Button>, 'button', onTheControl],
    ['Switch', () => <Switch checked onCheckedChange={noop} aria-label="Snap" />, 'button', onTheControl],
    ['MechanicalSwitch', () => <MechanicalSwitch checked onChange={noop} />, 'button', onTheControl],
    ['RotaryKnob', () => <RotaryKnob value={0.5} onChange={noop} min={0} max={1} />, '[role="slider"]', onTheControl],
    [
        'Fader',
        () => <Fader value={0} onChange={noop} />,
        '[data-role="fader-cap"] > div',
        'group-focus-visible:outline-hidden',
    ],
    [
        'Slider thumb',
        () => <Slider defaultValue={[50]} aria-label="Level" />,
        '[data-slot="slider-thumb"] > span',
        'group-focus-visible/thumb:outline-hidden',
    ],
];

describe('keyboard focus outline', () => {
    it.each(controls)('outlines %s on keyboard focus and only then', (_name, control, selector, outlineClass) => {
        const { container } = render(control());

        expect(container.querySelector(selector)).toHaveClass(outlineClass);
        // Unprefixed it would outline the control at rest.
        expect(container.querySelector('.outline-hidden')).toBeNull();
    });
});
