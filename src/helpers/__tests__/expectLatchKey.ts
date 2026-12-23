import { expect } from 'vitest';

type LatchKeyState = {
    /** The state colour the key is lit with when on. */
    readonly light: 'mute' | 'solo';
    readonly on: boolean;
};

/** A mute or solo button is one recessed key: lit in its meaning when on, plain when off, never a solid fill. */
export function expectLatchKey(button: HTMLElement, { light, on }: LatchKeyState): void {
    const classes = [...button.classList];
    const lights = classes.filter((name) => name.startsWith('[--key-light:'));

    expect(classes.filter((name) => /(?:^|:)bg-/u.test(name))).toEqual([]);
    expect(classes.includes('daw-key-on')).toBe(on);
    expect(classes.includes('daw-key')).toBe(!on);
    expect(lights).toEqual(on ? [`[--key-light:var(--color-state-${light})]`] : []);
}
