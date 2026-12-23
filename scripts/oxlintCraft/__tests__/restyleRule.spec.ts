import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../plugin.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
    languageOptions: { parserOptions: { lang: 'tsx' } },
});

const BUTTON = "import { Button } from '#/components/ui/button';";
const CN = "import { cn } from '#/utils/Styles/cn';";

const button = (props: string, preamble = '') => `${BUTTON} ${preamble} const node = <Button ${props} />;`;

const reports = (...props: string[]) => [
    { message: new RegExp(`its own look: ${props.map((prop) => `\`${prop}\``).join(', ')}\\. `) },
];

// oxlint/plugins-dev does not export the Rule type that RuleTester.run requires.
// @ts-expect-error oxlint plugins-dev keeps Rule internal, so the plugin shape cannot name it
ruleTester.run('no-shared-component-restyle', plugin.rules['no-shared-component-restyle'], {
    valid: [
        // Placement is the parent's business, with or without a variant in front of it.
        button('className="mt-2 -ml-1 flex-1 shrink-0 self-end w-full min-w-0 max-w-40"'),
        button('className="grow basis-0 justify-self-end place-self-center col-span-2 row-start-1 order-last"'),
        button('className="absolute inset-0 top-1 -right-1 bottom-0 left-2 start-0 end-0 z-10"'),
        button('className="sm:w-10 hover:mt-1 @md:hidden data-[state=open]:z-10 group-hover:!relative max-lg:-mt-1!"'),
        button(''),
        button('className=""'),
        button('className={undefined}'),
        button('onClick={save} aria-label="Save"'),

        // A spread is invisible to the rule.
        button('{...props}'),

        // The same name from somewhere else is not a shared component.
        'import { Button } from "./button"; const node = <Button className="p-4" style={{ color }} />;',
        'const Button = make(); const node = <Button className="p-4" />;',
        `${BUTTON} function Row({ Button }) { return <Button className="p-4" />; }`,
        'const node = <button className="p-4" style={{ color }} />;',

        // Same-file constants resolve.
        button('className={PLACE}', "const PLACE = 'mt-1 w-full';"),
        button('className={PLACE}', "const BASE = 'mt-1'; const PLACE = `${BASE} w-full` as const;"),
        button('className={WIDTHS[size]}', "const WIDTHS = { sm: 'w-4', lg: 'w-8' } as const;"),
        button('className={WIDTHS[step]}', "const WIDTHS = ['w-4', 'w-8'];"),
        button('className={PLACES.row}', "const PLACES = { row: 'mt-1', loud: 'p-4' };"),

        // Every branch of a composed class string only places.
        button("className={open ? 'mt-1' : undefined}"),
        button("className={open && 'mt-1'}"),
        button("className={open ? 'mt-1' : (wide ?? 'w-full')}", "const wide = 'w-8';"),
        button("className={`w-full ${open ? 'mt-1' : ''}`}"),
        button("className={`w-4${open ? ' mt-1' : ''}`}"),
        button("className={cn('w-full', open && 'mt-1', ['ml-1', flag ? 'mr-1' : null])}", CN),
        button("className={cn({ 'mt-1': open, hidden: !open })}", CN),
        button("className={clsx('w-full', { 'mt-1': open })}", "import clsx from 'clsx';"),
        button("className={join('mt-1')}", "import { cn as join } from '#/utils/Styles/cn';"),

        // `variant` is checked on Button only, and only for `bare`.
        button("variant={open ? 'default' : 'ghost'}"),
        button('variant={look}', "const look = 'primary';"),
        'import { Input } from \'#/components/ui/input\'; const node = <Input variant="bare" />;',

        // A prop that merely contains the word is not a class hook.
        button('classNames="p-4" classNameFor={pick}'),
    ],
    invalid: [
        { code: button('style={{ marginTop: 4 }}'), errors: reports('style') },
        {
            code: 'import { Fader } from \'#/components/daw/Fader\'; const node = <Fader labelClassName="mt-1" />;',
            errors: reports('labelClassName'),
        },
        { code: button('className="text-xs"'), errors: reports('className') },
        { code: button('className="mt-1 h-8"'), errors: reports('className') },
        { code: button('className="px-2"'), errors: reports('className') },
        { code: button('className="gap-1"'), errors: reports('className') },
        { code: button('className="size-7"'), errors: reports('className') },
        { code: button('className="min-h-6"'), errors: reports('className') },
        { code: button('className="flex"'), errors: reports('className') },
        { code: button('className="flex-col"'), errors: reports('className') },
        { code: button('className="sm:p-2"'), errors: reports('className') },
        { code: button('className="hover:bg-accent"'), errors: reports('className') },
        { code: button('className="inset-shadow-sm"'), errors: reports('className') },
        { code: button('className="inset-ring-1"'), errors: reports('className') },

        // A variant that moves the styling to another box is not placement of this one.
        { code: button('className="[&>svg]:mt-1"'), errors: reports('className') },
        { code: button('className="before:absolute"'), errors: reports('className') },
        { code: button('className="*:w-full"'), errors: reports('className') },

        // Beside a spread, what the element writes is still read.
        { code: button('{...props} className="p-4"'), errors: reports('className') },

        // Aliases, namespaces and the daw folder are all shared components.
        {
            code: 'import { Button as Key } from \'#/components/ui/button\'; const node = <Key className="p-4" />;',
            errors: reports('className'),
        },
        {
            code: 'import * as Menu from \'#/components/daw/DawMenuParts\'; const node = <Menu.Row className="p-4" />;',
            errors: reports('className'),
        },

        // What cannot be resolved counts as restyled.
        { code: button('className={className}'), errors: reports('className') },
        {
            code: button('className={PLACE}', "import { PLACE } from './classes';"),
            errors: reports('className'),
        },
        { code: button('className={place}', "let place = 'mt-1';"), errors: reports('className') },
        { code: button('className={place()}'), errors: reports('className') },
        { code: button("className={'mt-' + step}"), errors: reports('className') },
        { code: button('className={`mt-${step}`}'), errors: reports('className') },
        { code: button("className={cn('mt-1', extra)}", CN), errors: reports('className') },
        { code: button('className={cn(...extra)}', CN), errors: reports('className') },
        { code: button("className={cn('mt-1')}"), errors: reports('className') },
        { code: button('className={LOOP}', 'const LOOP = LOOP;'), errors: reports('className') },
        {
            code: button('className={PLACES[tone].root}', "const PLACES = { a: { root: 'mt-1' } };"),
            errors: reports('className'),
        },
        {
            code: button('className={PLACES[tone]}', "const PLACES = { a: { 'mt-1': true } };"),
            errors: reports('className'),
        },

        // One branch, key or entry that restyles is enough.
        { code: button("className={open ? 'mt-1' : 'p-1'}"), errors: reports('className') },
        { code: button("className={open && 'p-1'}"), errors: reports('className') },
        { code: button("className={wide || 'w-full'}", "const wide = 'p-1';"), errors: reports('className') },
        { code: button("className={`w-full ${open ? 'p-1' : ''}`}"), errors: reports('className') },
        { code: button("className={`m${open ? 't-1' : 'in-h-4'}`}"), errors: reports('className') },
        { code: button("className={cn('w-full', open && 'p-1')}", CN), errors: reports('className') },
        { code: button("className={cn({ 'mt-1': open, 'p-1': !open })}", CN), errors: reports('className') },
        { code: button("className={cn(['mt-1', ['p-1']])}", CN), errors: reports('className') },
        {
            code: button('className={WIDTHS[size]}', "const WIDTHS = { sm: 'w-4', lg: 'h-8' };"),
            errors: reports('className'),
        },
        {
            code: button('className={PLACES.loud}', "const PLACES = { row: 'mt-1', loud: 'p-4' };"),
            errors: reports('className'),
        },
        { code: button('className={PLACE}', "const PLACE = 'mt-1 p-4';"), errors: reports('className') },

        // A Button that can be bare draws whatever its caller gives it.
        { code: button('variant="bare"'), errors: reports('variant') },
        { code: button("variant={open ? 'bare' : 'ghost'}"), errors: reports('variant') },
        { code: button('variant={look}', "const look = 'bare';"), errors: reports('variant') },
        { code: button('variant={look}'), errors: reports('variant') },
        {
            code: 'import { Button as Key } from \'#/components/ui/button\'; const node = <Key variant="bare" />;',
            errors: reports('variant'),
        },

        // Several problems on one element are one use.
        {
            code: button('variant="bare" className="p-4" style={{ color }}'),
            errors: reports('variant', 'className', 'style'),
        },
    ],
});
