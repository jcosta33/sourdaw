/** The text of a decimal field as it is shown, with a true minus sign for the hyphen typed. */
export const showDecimalText = (text: string): string => text.replaceAll('-', '−');

/**
 * What was typed or pasted as a plain decimal, whole or still being typed (`-`, `1.`); `null` for anything a
 * number field would refuse.
 */
export const readDecimalText = (typed: string): string | null => {
    const plain = typed.trim().replaceAll('−', '-').replaceAll(',', '.');
    return /^-?\d*\.?\d*$/u.test(plain) ? plain : null;
};

/** The number plain text stands for; `null` while it holds no digit yet. */
export const parseDecimalText = (plain: string): number | null => (/\d/u.test(plain) ? Number(plain) : null);

type Step = { value: number; direction: 'up' | 'down'; min: number; max: number; step: number };

/** The next step from `value`, counting steps from the minimum as a number field does, within the range. */
export const stepDecimal = ({ value, direction, min, max, step }: Step): number => {
    const tolerance = 1e-6;
    const position = (value - min) / step;
    let next = Math.floor(position + tolerance) + 1;
    if (direction === 'down') {
        next = Math.ceil(position - tolerance) - 1;
    }
    const stepped = Number((min + next * step).toFixed(10));
    return Math.min(max, Math.max(min, stepped));
};
