import { expect } from 'vitest';

type LatchKeyState = {
    /** The lamp colour the key is lit with when on. */
    readonly light: 'mute' | 'solo';
    readonly on: boolean;
};

/** A mute or solo button is one recessed key: lit in its meaning when on, plain when off, never a solid fill. */
export function expectLatchKey(button: HTMLElement, { light, on }: LatchKeyState): void {
    const classes = [...button.classList];
    const lamps = classes.filter((name) => name.startsWith('[--lamp:'));

    expect(classes.filter((name) => /(?:^|:)bg-/u.test(name))).toEqual([]);
    expect(classes.includes('daw-key-on')).toBe(on);
    expect(classes.includes('daw-key')).toBe(!on);
    expect(classes.includes('daw-lamp-line')).toBe(on);
    expect(lamps).toEqual(on ? [`[--lamp:var(--color-lamp-${light})]`] : []);
}
