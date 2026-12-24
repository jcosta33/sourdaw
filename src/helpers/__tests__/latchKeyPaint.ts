type LatchKeyState = {
    /** The lamp colour the key is lit with when on. */
    readonly light: 'mute' | 'solo';
    readonly on: boolean;
};

type LatchKeyPaint = {
    readonly fills: string[];
    readonly lit: boolean;
    readonly plain: boolean;
    readonly line: boolean;
    readonly lamps: string[];
};

/** What a button's classes paint of the latch key treatment. */
export function latchKeyPaint(button: HTMLElement): LatchKeyPaint {
    const classes = [...button.classList];

    return {
        fills: classes.filter((name) => /(?:^|:)bg-/u.test(name)),
        lit: classes.includes('daw-key-on'),
        plain: classes.includes('daw-key'),
        line: classes.includes('daw-lamp-line'),
        lamps: classes.filter((name) => name.startsWith('[--lamp:')),
    };
}

/** A mute or solo button is one recessed key: lit in its meaning when on, plain when off, never a solid fill. */
export function expectedLatchKey({ light, on }: LatchKeyState): LatchKeyPaint {
    let lamps: string[] = [];
    if (on) {
        lamps = [`[--lamp:var(--color-lamp-${light})]`];
    }

    return { fills: [], lit: on, plain: !on, line: on, lamps };
}
