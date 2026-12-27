/**
 * What counts as using the primary colour: a colour utility or a token read naming it, and the brass
 * utilities, which are drawn with it.
 */

// Every Tailwind utility that takes a colour.
export const colourUtilities = [
    'accent',
    'bg',
    'border(?:-(?:[trblxyse]|bs|be))?',
    'caret',
    'decoration',
    'divide',
    'drop-shadow',
    'fill',
    'from',
    'inset-ring',
    'inset-shadow',
    'outline',
    'placeholder',
    'ring',
    'ring-offset',
    'shadow',
    'stroke',
    'text',
    'text-shadow',
    'to',
    'via',
].join('|');

// A variant (`focus:`), an opacity (`/10`) and either `!` sit outside the matched utility name. A
// script reads the token by its quoted name; the theme's own CSS declarations are unquoted.
export const primaryUse = new RegExp(
    [
        `(?<![\\w-])(?:${colourUtilities})-primary(?:-foreground)?(?![\\w-])`,
        `(?<![\\w-])daw-brass(?:-hover|-pressed)?(?![\\w-])`,
        `\\(--color-primary(?:-foreground)?(?![\\w-])`,
        `['"\`]--color-primary(?:-foreground)?['"\`]`,
    ].join('|'),
    'u'
);
