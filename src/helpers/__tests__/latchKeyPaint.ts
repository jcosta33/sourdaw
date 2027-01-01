type LatchKeyState = {
    /** What the latch means, which colours its label when on. A small `lit` latch lights its icon too. */
    readonly light: 'mute' | 'solo' | 'record' | 'play' | 'lit';
    readonly on: boolean;
};

type LatchKeyPaint = {
    readonly fills: string[];
    readonly lit: boolean;
    readonly plain: boolean;
    readonly marks: string[];
    readonly label: string[];
};

const RESTING_LABEL = 'text-text-secondary';
const ON_LABELS = {
    mute: 'text-letter-mute',
    solo: 'text-letter-solo',
    record: 'text-key-label',
    play: 'text-key-label',
    lit: 'text-text-primary',
} as const;

/** What a button's classes paint of the latch key treatment. */
export function latchKeyPaint(button: HTMLElement): LatchKeyPaint {
    const classes = Array.from(button.classList);
    const label = button.querySelector('span');
    const labelClasses = label === null ? [] : Array.from(label.classList);

    return {
        fills: classes.filter((name) => /(?:^|:)bg-/u.test(name)),
        lit: classes.includes('daw-key-on'),
        plain: classes.includes('daw-key'),
        marks: classes.filter((name) => /(?:^|:)daw-lamp/u.test(name)),
        label: labelClasses.filter((name) => /^text-(?:text-|letter-|key-label)/u.test(name)),
    };
}

/** A small latch is one recessed key: its label in its meaning when on, plain when off, never a solid fill. */
export function expectedLatchKey({ light, on }: LatchKeyState): LatchKeyPaint {
    const marks = on && light === 'lit' ? ['daw-lamp-icon'] : [];

    return { fills: [], lit: on, plain: !on, marks, label: [on ? ON_LABELS[light] : RESTING_LABEL] };
}
