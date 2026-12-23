/**
 * `no-shared-component-restyle`: a component from `#/components/{ui,daw}` owns its look, so a call
 * site may only say where it sits. It reads what one element writes: spreads, CSS files and the
 * callers of a wrapper are invisible to it.
 */

import { definitions } from './qualityRules.mjs';

const SHARED_SOURCE = /^#\/components\/(?:ui|daw)\//;
const BUTTON_SOURCE = '#/components/ui/button';
const CLASS_JOINERS = new Set(['cn', 'clsx']);
const MAX_ALTERNATIVES = 64;

// Heights, padding, gap and `size-` change what the component draws, so they are not here.
const PLACEMENT_UTILITY =
    /^(?:(?:m[xytrblse]?|basis|self|justify-self|place-self|col|row|order|top|right|bottom|left|start|end|z|w|min-w|max-w)-|inset-(?!shadow|ring)|(?:grow|shrink)(?:-|$)|(?:flex-(?:1|auto|none|initial)|absolute|relative|sticky|fixed|static|hidden)$)/;
// These variants, and any arbitrary selector, style a box other than the component's own.
const OTHER_BOX_VARIANT =
    /^(?:\[|\*|(?:before|after|placeholder|file|marker|selection|first-line|first-letter|backdrop|details-content)$)/;

const unwrap = (node) => {
    let value = node;
    while (
        value?.type === 'JSXExpressionContainer' ||
        value?.type === 'ChainExpression' ||
        value?.type === 'ParenthesizedExpression' ||
        value?.type === 'TSAsExpression' ||
        value?.type === 'TSNonNullExpression' ||
        value?.type === 'TSSatisfiesExpression'
    ) {
        value = value.expression;
    }
    return value;
};

/*
 * The string resolvers below return every string an expression can produce, or `undefined` when
 * that cannot be read from this file.
 */

const union = (lists) => (lists.includes(undefined) ? undefined : lists.flat());

/** The arguments of a class joiner end up side by side in one string. */
function joinedStrings(context, nodes, seen) {
    const strings = union(nodes.map((node) => (node === null ? [''] : classStrings(context, node, seen))));
    return strings && [strings.join(' ')];
}

function templateStrings(context, node, seen) {
    let built = [node.quasis[0].value.cooked];
    for (const [index, expression] of node.expressions.entries()) {
        const values = classStrings(context, expression, seen);
        if (values === undefined || built.length * values.length > MAX_ALTERNATIVES) {
            return undefined;
        }
        const tail = node.quasis[index + 1].value.cooked;
        built = built.flatMap((head) => values.map((value) => `${head}${value}${tail}`));
    }
    return built;
}

/** In a `clsx` object the keys are the classes. */
function keyStrings(context, property, seen) {
    if (property.type !== 'Property') {
        return undefined;
    }
    if (property.computed) {
        return classStrings(context, property.key, seen);
    }
    return [String(property.key.name ?? property.key.value)];
}

function constInitializer(context, identifier) {
    const [definition, ...others] = definitions(context, identifier);
    if (
        others.length > 0 ||
        definition?.type !== 'Variable' ||
        definition.parent?.kind !== 'const' ||
        definition.node.id.type !== 'Identifier'
    ) {
        return undefined;
    }
    return definition.node.init;
}

function containerEntries(container) {
    if (container?.type === 'ArrayExpression') {
        return container.elements.map((element, index) => [String(index), element]);
    }
    if (
        container?.type === 'ObjectExpression' &&
        container.properties.every((property) => property.type === 'Property' && !property.computed)
    ) {
        return container.properties.map((property) => [
            String(property.key.name ?? property.key.value),
            property.value,
        ]);
    }
    return undefined;
}

function staticKey(member) {
    if (!member.computed) {
        return member.property.name;
    }
    return member.property.type === 'Literal' ? String(member.property.value) : undefined;
}

/** A lookup in a flat same-file object or array: the named entry, or any entry when the key is dynamic. */
function memberStrings(context, member, seen) {
    const object = unwrap(member.object);
    if (object.type !== 'Identifier') {
        return undefined;
    }
    const entries = containerEntries(unwrap(constInitializer(context, object)));
    const key = staticKey(member);
    const picked = entries?.filter(([name]) => key === undefined || name === key);
    if (picked === undefined || picked.length === 0) {
        return undefined;
    }
    return union(
        picked.map(([, value]) => {
            if (value === null || unwrap(value).type === 'ObjectExpression') {
                return undefined;
            }
            return classStrings(context, value, seen);
        })
    );
}

function identifierStrings(context, identifier, seen) {
    if (identifier.name === 'undefined' && definitions(context, identifier).length === 0) {
        return [''];
    }
    const initializer = constInitializer(context, identifier);
    if (!initializer || seen.has(initializer)) {
        return undefined;
    }
    return classStrings(context, initializer, new Set([...seen, initializer]));
}

function isClassJoiner(context, callee) {
    if (callee.type !== 'Identifier') {
        return false;
    }
    const definition = definitions(context, callee)[0];
    if (definition?.type !== 'ImportBinding') {
        return false;
    }
    return CLASS_JOINERS.has(definition.node.imported?.name ?? callee.name);
}

function classStrings(context, node, seen = new Set()) {
    const value = unwrap(node);
    switch (value?.type) {
        case 'Literal':
            return [typeof value.value === 'string' ? value.value : ''];
        case 'TemplateLiteral':
            return templateStrings(context, value, seen);
        case 'ConditionalExpression':
            return union([value.consequent, value.alternate].map((branch) => classStrings(context, branch, seen)));
        case 'LogicalExpression': {
            // The left of `&&` only decides whether the right is used.
            const left = value.operator === '&&' ? [''] : classStrings(context, value.left, seen);
            return union([left, classStrings(context, value.right, seen)]);
        }
        case 'ArrayExpression':
            return joinedStrings(context, value.elements, seen);
        case 'ObjectExpression': {
            const keys = union(value.properties.map((property) => keyStrings(context, property, seen)));
            return keys && [keys.join(' ')];
        }
        case 'CallExpression':
            return isClassJoiner(context, value.callee) ? joinedStrings(context, value.arguments, seen) : undefined;
        case 'MemberExpression':
            return memberStrings(context, value, seen);
        case 'Identifier':
            return identifierStrings(context, value, seen);
        default:
            return undefined;
    }
}

/** Splits `hover:sm:mt-1` at the colons that are not inside a bracketed value. */
function splitVariants(token) {
    const parts = [''];
    let depth = 0;
    for (const character of token) {
        if (character === '[' || character === '(') {
            depth += 1;
        } else if (character === ']' || character === ')') {
            depth -= 1;
        }
        if (character === ':' && depth === 0) {
            parts.push('');
        } else {
            parts[parts.length - 1] += character;
        }
    }
    return parts;
}

function isPlacement(token) {
    const variants = splitVariants(token);
    const utility = variants.pop().replace(/^!?-?|!$/g, '');
    return !variants.some((variant) => OTHER_BOX_VARIANT.test(variant)) && PLACEMENT_UTILITY.test(utility);
}

function onlyPlaces(strings) {
    if (strings === undefined) {
        return false;
    }
    return strings.every((string) => string.split(/\s+/).filter(Boolean).every(isPlacement));
}

function restyles(context, attribute, isButton) {
    const prop = attribute.name.name;
    if (prop === 'style' || prop.endsWith('ClassName')) {
        return true;
    }
    if (prop === 'className') {
        return !onlyPlaces(classStrings(context, attribute.value));
    }
    if (prop === 'variant' && isButton) {
        const variants = classStrings(context, attribute.value);
        return variants === undefined || variants.includes('bare');
    }
    return false;
}

/** The import behind a JSX element name, when it is one of the shared components. */
function sharedComponent(context, name) {
    let root = name;
    while (root.type === 'JSXMemberExpression') {
        root = root.object;
    }
    const definition = definitions(context, root)[0];
    if (definition?.type !== 'ImportBinding' || !SHARED_SOURCE.test(definition.parent.source.value)) {
        return undefined;
    }
    const imported = name.type === 'JSXMemberExpression' ? name.property.name : definition.node.imported?.name;
    return { isButton: definition.parent.source.value === BUTTON_SOURCE && imported === 'Button' };
}

export const noSharedComponentRestyle = {
    meta: {
        type: 'problem',
        docs: { description: 'Disallow restyling a component from the shared `ui` and `daw` folders.' },
        schema: [],
    },
    create(context) {
        return {
            JSXOpeningElement(node) {
                const component = sharedComponent(context, node.name);
                if (component === undefined) {
                    return;
                }
                const restyling = node.attributes.filter(
                    (attribute) => attribute.type === 'JSXAttribute' && restyles(context, attribute, component.isButton)
                );
                if (restyling.length === 0) {
                    return;
                }
                const props = restyling.map((attribute) => `\`${attribute.name.name}\``).join(', ');
                context.report({
                    node,
                    message: `A shared component owns its own look: ${props}. Pick a named choice (a variant or size), let the parent element place it, or use DawHitArea for a press area that draws its own content.`,
                });
            },
        };
    },
};
