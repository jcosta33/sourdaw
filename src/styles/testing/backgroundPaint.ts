/**
 * Everything that can paint behind a control's label: a background class on the control or inside it,
 * under any variant (a `bg-*`, a `daw-*` surface or an arbitrary one), and an inline background.
 *
 * A contrast case reads its surfaces from one utility, so it asserts that this lists only that utility.
 */
export function backgroundPaint(control: Element): string[] {
    return [control, ...control.querySelectorAll('*')].flatMap((element) => {
        const classes = Array.from(element.classList).filter((name) =>
            /(?:^|:)!?(?:bg-|daw-|\[background)/u.test(name)
        );
        const style = element.getAttribute('style') ?? '';
        return style.includes('background') ? [...classes, `style="${style}"`] : classes;
    });
}
