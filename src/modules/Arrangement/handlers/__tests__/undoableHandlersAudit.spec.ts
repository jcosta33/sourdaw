import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
    type ConciseBody,
    type Expression,
    type Node,
    type SourceFile,
    ScriptKind,
    ScriptTarget,
    SyntaxKind,
    createSourceFile,
    forEachChild,
    isArrowFunction,
    isAsExpression,
    isBinaryExpression,
    isBlock,
    isCallExpression,
    isConditionalExpression,
    isFunctionDeclaration,
    isFunctionExpression,
    isIdentifier,
    isNonNullExpression,
    isObjectLiteralExpression,
    isParenthesizedExpression,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isReturnStatement,
    isSatisfiesExpression,
    isShorthandPropertyAssignment,
    isStringLiteral,
    isVariableDeclaration,
} from 'typescript';
import { describe, expect, it } from 'vitest';

import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';

import { getArrangementHandlers } from '../../useCases/getArrangementHandlers';

const ARRANGEMENT_ROOT = resolve(__dirname, '../..');

/**
 * The action types Arrangement sources name as an `inverseAction` or a `redoAction`,
 * read off the syntax tree.
 *
 * Derived rather than listed: a written-down list only audits names someone remembered,
 * so a new handler's author never touches it. It reads the property, its shorthand, and
 * an assignment to a property of either name (how describe-then-finalize handlers name
 * their inverse), then follows the value through conditionals, `??`, `||` and `&&`,
 * parentheses, `as`/`satisfies`/`!`, local `const`s and calls, taking each object
 * literal's **own** `type` property.
 *
 * The assignment match intentionally ignores the receiver: a holder named `pending` is no
 * less an inverse than a describe result. It does not see a `type` from a spread, another
 * object or an imported function, or a non-string `type`; nor does it descend into a
 * matched literal's nested objects, where a payload's own `type` would name a handler
 * that does not exist.
 */
const INVERSE_ACTION_KEYS = new Set(['inverseAction', 'redoAction']);

/** `??`, `||` and `&&`: each yields one of its two operands, so both can be the action. */
const FALLBACK_OPERATORS = new Set([
    SyntaxKind.QuestionQuestionToken,
    SyntaxKind.BarBarToken,
    SyntaxKind.AmpersandAmpersandToken,
]);

/**
 * What a function body can hand back. Nested functions are skipped: a callback's `return`
 * is its own result, not the enclosing function's, and attributing it would invent a name.
 */
function returnExpressions(body: ConciseBody | undefined): Expression[] {
    if (!body) {
        return [];
    }
    if (!isBlock(body)) {
        return [body];
    }
    const found: Expression[] = [];
    const visit = (node: Node): void => {
        if (isFunctionDeclaration(node) || isFunctionExpression(node) || isArrowFunction(node)) {
            return;
        }
        if (isReturnStatement(node) && node.expression) {
            found.push(node.expression);
        }
        forEachChild(node, visit);
    };
    forEachChild(body, visit);
    return found;
}

/**
 * Local names an inverse expression can stand behind: `const` initializers and the
 * expressions functions declared alongside it return.
 *
 * A name is mapped to every declaration carrying it rather than to one, because two blocks
 * may each declare `const inverse`. Resolving both over-approximates only when a
 * name shadows another, and the alternative — resolving neither — loses real inverses.
 */
type LocalScope = {
    readonly values: ReadonlyMap<string, readonly Expression[]>;
    readonly returns: ReadonlyMap<string, readonly Expression[]>;
};

function readLocalScope(file: SourceFile): LocalScope {
    const values = new Map<string, Expression[]>();
    const returns = new Map<string, Expression[]>();
    const push = (into: Map<string, Expression[]>, name: string, expressions: Expression[]): void => {
        into.set(name, [...(into.get(name) ?? []), ...expressions]);
    };
    const visit = (node: Node): void => {
        if (isFunctionDeclaration(node) && node.name) {
            push(returns, node.name.text, returnExpressions(node.body));
        }
        if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer) {
            if (isArrowFunction(node.initializer) || isFunctionExpression(node.initializer)) {
                push(returns, node.name.text, returnExpressions(node.initializer.body));
            } else {
                push(values, node.name.text, [node.initializer]);
            }
        }
        forEachChild(node, visit);
    };
    visit(file);
    return { values, returns };
}

/** Strips the wrappers that carry a value through unchanged, so `{ … } as const` and
 *  `(x)!` are read as the value inside rather than as opaque expressions. */
function unwrap(expression: Expression): Expression {
    if (
        isParenthesizedExpression(expression) ||
        isAsExpression(expression) ||
        isSatisfiesExpression(expression) ||
        isNonNullExpression(expression)
    ) {
        return unwrap(expression.expression);
    }
    return expression;
}

function collectActionTypes(expression: Expression, scope: LocalScope, into: Set<string>, seen: Set<Expression>): void {
    const node = unwrap(expression);
    // A `const` can be reached twice, and `const x = flag ? x : y` would otherwise recur
    // forever. Every type it named is already in `into` by the second visit.
    if (seen.has(node)) {
        return;
    }
    seen.add(node);
    if (isConditionalExpression(node)) {
        collectActionTypes(node.whenTrue, scope, into, seen);
        collectActionTypes(node.whenFalse, scope, into, seen);
        return;
    }
    if (isBinaryExpression(node) && FALLBACK_OPERATORS.has(node.operatorToken.kind)) {
        collectActionTypes(node.left, scope, into, seen);
        collectActionTypes(node.right, scope, into, seen);
        return;
    }
    if (isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
            if (!isPropertyAssignment(property) || !isIdentifier(property.name) || property.name.text !== 'type') {
                continue;
            }
            const value = unwrap(property.initializer);
            if (isStringLiteral(value)) {
                into.add(value.text);
            }
        }
        return;
    }
    if (isIdentifier(node)) {
        for (const initializer of scope.values.get(node.text) ?? []) {
            collectActionTypes(initializer, scope, into, seen);
        }
        return;
    }
    if (isCallExpression(node) && isIdentifier(node.expression)) {
        for (const returned of scope.returns.get(node.expression.text) ?? []) {
            collectActionTypes(returned, scope, into, seen);
        }
    }
}

/** Exercised directly by the ternary case below, on a real handler, so the extraction is
 *  proved against production syntax rather than synthetic input shaped to match it. */
function readInverseActionTypesInSource(path: string, text: string): string[] {
    const file = createSourceFile(
        path,
        text,
        ScriptTarget.Latest,
        true,
        path.endsWith('.tsx') ? ScriptKind.TSX : ScriptKind.TS
    );
    const scope = readLocalScope(file);
    const types = new Set<string>();
    const seen = new Set<Expression>();
    const visit = (node: Node): void => {
        if (isPropertyAssignment(node) && isIdentifier(node.name) && INVERSE_ACTION_KEYS.has(node.name.text)) {
            collectActionTypes(node.initializer, scope, types, seen);
        }
        if (isShorthandPropertyAssignment(node) && INVERSE_ACTION_KEYS.has(node.name.text)) {
            collectActionTypes(node.name, scope, types, seen);
        }
        if (
            isBinaryExpression(node) &&
            node.operatorToken.kind === SyntaxKind.EqualsToken &&
            isPropertyAccessExpression(node.left) &&
            INVERSE_ACTION_KEYS.has(node.left.name.text)
        ) {
            collectActionTypes(node.right, scope, types, seen);
        }
        forEachChild(node, visit);
    };
    visit(file);
    return [...types].sort();
}

function collectFiles(directory: string, matches: (name: string) => boolean, found: string[] = []): string[] {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            collectFiles(path, matches, found);
            continue;
        }
        if (matches(entry.name)) {
            found.push(path);
        }
    }
    return found;
}

function isSpecFile(name: string): boolean {
    return name.endsWith('.spec.ts') || name.endsWith('.spec.tsx');
}

function collectSpecFiles(directory: string, found: string[] = []): string[] {
    return collectFiles(directory, isSpecFile, found);
}

function isSourceFile(name: string): boolean {
    return (name.endsWith('.ts') || name.endsWith('.tsx')) && !isSpecFile(name);
}

/** Reads the set off the Arrangement sources, skipping tests — a test quoting an
 *  inverse in an assertion is describing a handler, not declaring one. */
function readInverseActionTypes(): string[] {
    const types = new Set<string>();
    for (const path of collectFiles(ARRANGEMENT_ROOT, isSourceFile)) {
        for (const type of readInverseActionTypesInSource(path, readFileSync(path, 'utf8'))) {
            types.add(type);
        }
    }
    return [...types].sort();
}

/** Every Arrangement test, concatenated, so coverage is read off the corpus that
 *  actually exists rather than a list in the audit that drifts the day it is written. */
function readSpecCorpus(): string {
    return collectSpecFiles(ARRANGEMENT_ROOT)
        .filter((path) => !path.endsWith('undoableHandlersAudit.spec.ts'))
        .map((path) => readFileSync(path, 'utf8'))
        .join('\n');
}

function handlerEntries() {
    return Object.entries(getArrangementHandlers());
}

describe('Arrangement undoable handlers audit', () => {
    it('resolves a registry with undoable handlers in it', () => {
        // Guards every audit below: each one passes vacuously against an empty or
        // unresolvable registry, which is exactly how this audit could go green while
        // observing nothing at all.
        expect(handlerEntries().filter(([, handler]) => handler.undoable).length).toBeGreaterThan(0);
    });

    it('covers every undoable handler with a spec that names its action', () => {
        const corpus = readSpecCorpus();
        const uncovered = handlerEntries()
            .filter(([, handler]) => handler.undoable)
            .map(([type]) => type)
            .filter((type) => !corpus.includes(`'${type}'`))
            .sort();

        // Registry growth fails here: a newly registered undoable handler has no test
        // naming its action type until someone writes one. This is a coverage floor,
        // not proof of behaviour — the round trips that prove an inverse actually
        // restores the original state live in the integration cases this corpus includes.
        expect(uncovered).toEqual([]);
    });

    it('reads inverse-action types off the Arrangement sources', () => {
        // Guards the two audits below the same way the registry check guards the rest:
        // a regex that stopped matching would leave them iterating an empty set and
        // passing while observing nothing. The floor sits far below the live count so
        // ordinary churn never touches it.
        expect(readInverseActionTypes().length).toBeGreaterThan(5);
    });

    it('reads an inverse written behind a ternary, not only a direct object literal', () => {
        // `setAutomationMode` writes `inverseAction: track ? { type: … } : null` — a
        // real, registered, unconditional inverse in the shape most handlers here use.
        // Reading just that handler is what makes this discriminating: asserting only
        // against the whole set would pass on any other handler naming the same type.
        const path = join(ARRANGEMENT_ROOT, 'handlers', 'track', 'setAutomationMode.ts');
        expect(readInverseActionTypesInSource(path, readFileSync(path, 'utf8'))).toContain('setAutomationMode');
        expect(readInverseActionTypes()).toContain('setAutomationMode');
    });

    it('reads an inverse assigned in execute, not only one named in a describe result', () => {
        // `handleLoadTrackTemplate` cannot name its inverse in `describe`: a template
        // appends any number of tracks and none of their ids exist yet. It returns
        // `inverseAction: null` as a placeholder and assigns the real action in `execute`.
        // The whole inverse lives in an assignment, a node kind object-literal matching
        // never reaches, and three time-operation handlers use the same idiom.
        //
        // Read against this one handler deliberately: `discardCreatedTracks` also appears
        // as an ordinary literal in `createFolder`, so the aggregate carries the name
        // whether or not the assignment shape is read at all.
        const path = join(ARRANGEMENT_ROOT, 'handlers', 'template', 'handleLoadTrackTemplate.ts');
        expect(readInverseActionTypesInSource(path, readFileSync(path, 'utf8'))).toContain('discardCreatedTracks');
    });

    it('registers every action type named as an inverse or redo action', () => {
        // An Arrangement command may unwind through another module's handler —
        // `arpeggiate` restores through MIDI's `restoreMidiClipNotes` — so the registry
        // this checks against is every registry an Arrangement inverse can name.
        const registered = new Set([
            ...handlerEntries().map(([type]) => type),
            ...Object.keys(getMidiNoteTransformHandlers()),
        ]);
        const missing = readInverseActionTypes().filter((type) => !registered.has(type));

        // An unregistered inverse makes undo a silent no-op: the entry is popped, the
        // dispatch resolves to nothing, and the edit stays applied.
        expect(missing).toEqual([]);
    });

    it('covers every action type named as an inverse or redo action with a spec', () => {
        const corpus = readSpecCorpus();
        const uncovered = readInverseActionTypes().filter((type) => !corpus.includes(`'${type}'`));

        // The coverage floor above only sees handlers marked `undoable`, which is the
        // forward half of every pair. An inverse is the half that runs when a musician
        // is trying to get work back, and a dedicated one — `restoreTrackClipStates`,
        // `discardCreatedTracks` — is not `undoable` and so is invisible there.
        expect(uncovered).toEqual([]);
    });
});
