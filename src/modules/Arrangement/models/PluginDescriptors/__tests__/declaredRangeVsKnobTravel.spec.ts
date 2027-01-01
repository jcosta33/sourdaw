import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    RUST_NUMBER,
    readRustConstReferences,
    type RustConstReferences,
} from '#/infra/testing/__tests__/rustConstReferences';

import { BUILTIN_PLUGINS } from '../../DeviceParameter';

/**
 * A control's declared range and its actual UI travel can disagree, and nothing
 * in this repo noticed.
 *
 * While they disagree and nothing clamps against the declaration, nothing
 * visibly breaks — the knob sweeps its own travel and the engine takes whatever
 * arrives. The moment a write routes through `setDeviceParameter`, which clamps
 * to `minValue`/`maxValue`, **the knob truncates mid-sweep**. #1474 found three
 * on Crumbs by hand (`masterGain` declared 0..1 against a 0..2 knob, `decay`
 * 2 s against 5 s, `release` 5 s against 10 s) and said explicitly that nothing
 * checks this. `release` additionally feeds the export tail
 * (`CrumbsDescriptor.ts:28`, `tail.parameterId: 'release'`), so the
 * under-declaration would have cut a long release short in a bounce.
 *
 * ## What this census compares, and what it cannot
 *
 * The honest statement of the invariant is a **three-way** one:
 *
 *     declared range  ==  knob travel  ==  engine clamp
 *
 * Two of those legs are derivable for every parameter this file compares; the
 * third is derivable for 116 of the 190. So the census is **three-way where it
 * can be and two-way where it cannot**, and it says which is which rather than
 * implying uniform coverage. A two-way row that is honest beats a three-way one
 * that fabricates a clamp from a comment.
 *
 * **Leg 1 — declared range.** `param.minValue` / `param.maxValue`, read off
 * `BUILTIN_PLUGINS` at test time. This is the number `setDeviceParameter` clamps
 * to, so it is the leg that does the truncating.
 *
 * **Leg 2 — knob travel.** The `min={…}` / `max={…}` numeric literals on the
 * control, read out of the device's `presentations/` TSX. There is no single
 * place this lives: `RotaryKnob` takes `min`/`max` as optional props
 * (`src/components/daw/RotaryKnob.tsx:58-59`) defaulting to **0..100**
 * (`:106-107`), and every panel wraps it in its own local `Knob` that forwards
 * them. What varies between panels is not the travel but the *binding* — how the
 * element says which parameter it drives. That variance is itself a finding and
 * is enumerated in `BINDING_ATTRIBUTES` below.
 *
 * A bound or an id may also arrive as an **imported reference** rather than a
 * literal: the constants-extraction campaign authored a cutoff as
 * `min={MIN_AUDIBLE_FREQ_HZ}` / `max={MAX_AUDIBLE_FREQ_HZ}` and a gain trim as
 * `min={GAIN_TRIM_DB.min}`, and Gluten and Crust name their ids through
 * `param={GLUTEN_PARAM_IDS.threshold}`-style member references. Dropping the
 * reference would drop the knob from attribution — silently, since the knob
 * would leave `compared` without joining any other pin — so the reader follows
 * the reference into the file it was imported from and reads the value there,
 * as text and never through an import (Arrangement specs may not import device
 * models; `deps:validate` forbids it). See `readImportedReferences`.
 *
 * **Leg 3 — engine clamp.** The two-sided numeric `value.clamp(a, b)` in the
 * Rust `set_param` arm, or in an explicitly mapped one-hop setter whose matching
 * arm passes raw `value` into the clamped parameter. Sources are split per
 * exclusive alternative where a device has one. Covers 116 of 190; every shape
 * it cannot read is named in `ENGINE_CLAMP_COVERAGE`, at the point where the
 * derivation stops.
 *
 * An arm name or a bound may also arrive as an **imported const reference**
 * rather than a literal: the shared-constants campaign rewrote Rust authoring
 * as `"threshold" => value.clamp(THRESHOLD_MIN_DB, THRESHOLD_MAX_DB)` and
 * `DECAY =>` in `crates/daw-dsp/src/params.rs` consts. Dropping the reference
 * would drop the parameter from `threeWay` and the arm name from `contested`
 * — silently, since the row would leave the census without joining any pin —
 * so the reader follows the reference into the module the file's `use` names
 * and reads the `pub const NAME: TYPE = VALUE;` there, as text. The same
 * refusal discipline as the TS leg applies: only a const whose value is a
 * literal number or string resolves; a computed, re-exported, or tuple value
 * stays a counted gap. See `readRustConstReferences`.
 *
 * ## Coverage is part of the claim
 *
 * A total is not a census. The first revision of this file said "184 across 13
 * devices" and was 184 across **seven** — `native-scoring`, `toaster`, `levain`,
 * `proof`, `yeast` and `grand-boule` were all at zero, and #1474's exact defect
 * could be re-created on `masterGain` in three of them at once, against three
 * shipped `max={2}` knobs, with every assertion green. Four of those six are now
 * covered; two are not, and both are named with their cause in the per-device
 * pin. **`comparedPerDevice` is asserted by identity for that reason** — a
 * device that silently falls to zero is the failure mode this census exists to
 * catch, turned on itself.
 *
 * ## Why the comparison is not a tautology
 *
 * The trap this campaign has been bitten by (`descriptorEngineParamWeld`'s
 * cross-engine blind spot) is an expected value derived from the same source as
 * the actual. It is a live risk *here specifically*, because for a device with
 * no bespoke panel the generic inspector control reads its slider bounds
 * straight off the descriptor —
 * `TimelineEditor/presentations/views/Inspector/DeviceParameterControl.tsx:205-206`
 * (`const min = isLog ? 0 : param.minValue`) — so comparing those two would be
 * comparing `param.minValue` with itself and would pass on every possible
 * defect. Those devices are therefore **excluded by construction** and counted
 * as `generic-ui`; only devices with a hand-written panel, whose literals were
 * typed by a person independently of the descriptor, are compared.
 */

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../../../../');

// ── Source reading ─────────────────────────────────────────────────────────

function stripComments(source: string): string {
    return source.replaceAll(/\/\*[\S\s]*?\*\//g, ' ').replaceAll(/\/\/[^\n]*/g, ' ');
}

function readDelimited(source: string, openIndex: number, openChar: string, closeChar: string): string {
    let depth = 0;
    let inString = false;
    let quote = '';
    for (let index = openIndex; index < source.length; index++) {
        const char = source[index]!;
        if (inString) {
            if (char === '\\') {
                index++;
                continue;
            }
            if (char === quote) {
                inString = false;
            }
            continue;
        }
        if (char === '/' && source[index + 1] === '/') {
            const newline = source.indexOf('\n', index + 2);
            index = newline === -1 ? source.length : newline;
            continue;
        }
        if (char === '/' && source[index + 1] === '*') {
            const closeComment = source.indexOf('*/', index + 2);
            index = closeComment === -1 ? source.length : closeComment + 1;
            continue;
        }
        if (char === '"' || char === "'" || char === '`') {
            inString = true;
            quote = char;
            continue;
        }
        if (char === openChar) {
            depth++;
            continue;
        }
        if (char === closeChar) {
            depth--;
            if (depth === 0) {
                return source.slice(openIndex, index + 1);
            }
        }
    }
    return source.slice(openIndex);
}

/**
 * The braced expression starting at `openIndex`.
 *
 * String-aware, because a `readout={`${x}%`}` or a label containing a brace
 * would otherwise close the expression early and truncate the attribute.
 */
function readBraced(source: string, openIndex: number): string {
    return readDelimited(source, openIndex, '{', '}');
}

/** The bracketed expression starting at `openIndex`, string- and comment-aware. */
function readBracketed(source: string, openIndex: number): string {
    return readDelimited(source, openIndex, '[', ']');
}

function skipTrivia(source: string, start: number): number {
    let index = start;
    while (index < source.length) {
        const char = source[index]!;
        if (/\s/.test(char)) {
            index++;
            continue;
        }
        if (char === '/' && source[index + 1] === '/') {
            const newline = source.indexOf('\n', index + 2);
            index = newline === -1 ? source.length : newline + 1;
            continue;
        }
        if (char === '/' && source[index + 1] === '*') {
            const closeComment = source.indexOf('*/', index + 2);
            index = closeComment === -1 ? source.length : closeComment + 2;
            continue;
        }
        break;
    }
    return index;
}

function scanTopLevelEnd(source: string, start: number, stopChars: string): number {
    let braceDepth = 0;
    let bracketDepth = 0;
    let parenDepth = 0;
    let inString = false;
    let quote = '';
    for (let index = start; index < source.length; index++) {
        const char = source[index]!;
        if (inString) {
            if (char === '\\') {
                index++;
                continue;
            }
            if (char === quote) {
                inString = false;
            }
            continue;
        }
        if (char === '/' && source[index + 1] === '/') {
            const newline = source.indexOf('\n', index + 2);
            index = newline === -1 ? source.length : newline;
            continue;
        }
        if (char === '/' && source[index + 1] === '*') {
            const closeComment = source.indexOf('*/', index + 2);
            index = closeComment === -1 ? source.length : closeComment + 1;
            continue;
        }
        if (char === '"' || char === "'" || char === '`') {
            inString = true;
            quote = char;
            continue;
        }
        if (char === '{') {
            braceDepth++;
            continue;
        }
        if (char === '[') {
            bracketDepth++;
            continue;
        }
        if (char === '(') {
            parenDepth++;
            continue;
        }
        const atTopLevel = braceDepth === 0 && bracketDepth === 0 && parenDepth === 0;
        if (atTopLevel && stopChars.includes(char)) {
            return index;
        }
        if (char === '}') {
            braceDepth--;
            continue;
        }
        if (char === ']') {
            bracketDepth--;
            continue;
        }
        if (char === ')') {
            parenDepth--;
        }
    }
    return source.length;
}

function readObjectMember(objectBody: string, member: string): string | null {
    if (!objectBody.startsWith('{') || !objectBody.endsWith('}')) {
        return null;
    }
    let index = 1;
    const limit = objectBody.length - 1;
    while (index < limit) {
        index = skipTrivia(objectBody, index);
        if (index >= limit) {
            break;
        }
        if (objectBody[index] === ',') {
            index++;
            continue;
        }
        const keyMatch = /^[A-Za-z_$][\w$]*/.exec(objectBody.slice(index, limit));
        if (keyMatch !== null) {
            const key = keyMatch[0];
            const afterKey = skipTrivia(objectBody, index + key.length);
            if (objectBody[afterKey] === ':') {
                const valueStart = skipTrivia(objectBody, afterKey + 1);
                const valueEnd = scanTopLevelEnd(objectBody, valueStart, ',}');
                if (key === member) {
                    const rawValue = objectBody.slice(valueStart, valueEnd).trim();
                    return rawValue.replace(/\s+as\s+const$/, '').trim();
                }
                index = valueEnd;
                continue;
            }
        }
        index = scanTopLevelEnd(objectBody, index, ',}');
    }
    return null;
}

function readTupleElement(arrayBody: string, targetIndex: number): string | null {
    if (
        !arrayBody.startsWith('[') ||
        !arrayBody.endsWith(']') ||
        targetIndex < 0 ||
        !Number.isInteger(targetIndex)
    ) {
        return null;
    }
    let index = 1;
    const limit = arrayBody.length - 1;
    let elementIndex = 0;
    while (index < limit) {
        index = skipTrivia(arrayBody, index);
        if (index >= limit) {
            break;
        }
        if (arrayBody[index] === ',') {
            elementIndex++;
            index++;
            continue;
        }
        const elementEnd = scanTopLevelEnd(arrayBody, index, ',]');
        if (elementIndex === targetIndex) {
            const rawElement = arrayBody
                .slice(index, elementEnd)
                .trim()
                .replace(/\s+as\s+const$/, '')
                .trim();
            return rawElement === '' ? null : rawElement;
        }
        index = elementEnd;
        if (arrayBody[index] === ',') {
            elementIndex++;
            index++;
        }
    }
    return null;
}

/**
 * The opening JSX tag starting at `start`.
 *
 * Depth tracking is what makes this usable: an `onChange={(v) => setParam('x',
 * v)}` attribute contains `>` inside an arrow function, and a naive scan to the
 * first `>` would cut the tag in half and lose every prop after it — including
 * `min` and `max`, which are conventionally written after `onChange`.
 */
function readTag(source: string, start: number): string | null {
    let depth = 0;
    let inString = false;
    let quote = '';
    for (let index = start; index < source.length; index++) {
        const char = source[index]!;
        if (inString) {
            if (char === '\\') {
                index++;
                continue;
            }
            if (char === quote) {
                inString = false;
            }
            continue;
        }
        if (char === '"' || char === "'" || char === '`') {
            inString = true;
            quote = char;
            continue;
        }
        if (char === '{') {
            depth++;
            continue;
        }
        if (char === '}') {
            depth--;
            continue;
        }
        if (char === '>' && depth === 0) {
            return source.slice(start, index + 1);
        }
    }
    return null;
}

function collectTsx(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
            if (entry === '__tests__') {
                continue;
            }
            collectTsx(full, out);
            continue;
        }
        if (entry.endsWith('.tsx')) {
            out.push(full);
        }
    }
    return out;
}

const NUMBER = String.raw`-?\d+(?:\.\d+)?(?:e-?\d+)?`;
/**
 * A numeric literal in a constants file, where `20_000`-style digit separators
 * are legal TypeScript (`MAX_AUDIBLE_FREQ_HZ = 20_000`). The panel-facing
 * `NUMBER` needs none because a separated literal never appears inside a tag.
 */
const SEPARATED_NUMBER = String.raw`-?\d[\d_]*(?:\.[\d_]+)?(?:e-?\d+)?`;

/** The value of JSX attribute `name`: a braced expression, or a quoted string. */
function readAttribute(tag: string, name: string): string | null {
    const attribute = new RegExp(String.raw`\b${name}=`, 'g');
    let match = attribute.exec(tag);
    while (match !== null) {
        const after = match.index + match[0].length;
        if (tag[after] === '{') {
            return readBraced(tag, after);
        }
        const quoted = /^(["'])((?:[^\\]|\\.)*?)\1/.exec(tag.slice(after));
        if (quoted !== null) {
            return quoted[0];
        }
        match = attribute.exec(tag);
    }
    return null;
}

// ── Imported references ─────────────────────────────────────────────────────

type ImportedReferences = {
    readonly importedFilePath: (name: string) => string | null;
    /** The id named by an imported string literal constant. */
    readonly string: (name: string) => string | null;
    /** The id a `TABLE.member` reference names, when TABLE is an imported object of quoted ids. */
    readonly tableMember: (base: string, member: string) => string | null;
    /** The number an imported constant — or one member of an imported constant object — resolves to. */
    readonly number: (expression: string) => number | null;
};

/**
 * Follows one panel's imported references to the values their files author.
 *
 * Resolves only literal `export const` values: a number, a quoted id, or an
 * object with literal members. Anything else — a computed value, a re-export,
 * a function — stays unresolved, and the knob carrying it falls into
 * `unboundKnobs`/`noKnob` where the gap is counted rather than guessed at. That
 * refusal is the same discipline the Rust leg applies to named-constant bounds:
 * a value this reader cannot see written down is not a value it claims.
 */
function readImportedReferences(importingFile: string): ImportedReferences {
    const source = readFileSync(importingFile, 'utf8');

    // Local name → import specifier. `A as B` binds `B`; plain `A` binds `A`.
    const specifier = new Map<string, string>();
    for (const statement of source.matchAll(/^import\s+\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/gm)) {
        for (const clause of statement[1]!.split(',')) {
            const name = /\bas\s+([\w$]+)\s*$/.exec(clause)?.[1] ?? clause.trim();
            if (name !== '') {
                specifier.set(name, statement[2]!);
            }
        }
    }

    /** The `#/…` alias and relative forms the panels use, resolved to a file on disk. */
    const importedFilePath = (name: string): string | null => {
        const from = specifier.get(name);
        if (from === undefined) {
            return null;
        }
        let rooted: string;
        if (from.startsWith('#/')) {
            rooted = join(REPO_ROOT, 'src', from.slice(2));
        } else {
            rooted = resolve(dirname(importingFile), from);
        }
        return [`${rooted}.ts`, `${rooted}.tsx`].find((candidate) => existsSync(candidate)) ?? null;
    };

    /** One `export const`'s literal: a scalar's text, or a balanced object/array body. */
    const readExportedLiteral = (
        path: string,
        name: string
    ): { scalar: string } | { objectBody: string } | { arrayBody: string } | null => {
        const file = readFileSync(path, 'utf8');
        const anchor = new RegExp(String.raw`export const ${name}\s*=`).exec(file);
        if (anchor === null) {
            return null;
        }
        const rest = file.slice(anchor.index + anchor[0].length).trimStart();
        if (rest.startsWith('{')) {
            return { objectBody: readBraced(rest, 0) };
        }
        if (rest.startsWith('[')) {
            return { arrayBody: readBracketed(rest, 0) };
        }
        const end = rest.search(/[;\n]/);
        const scalar = (end === -1 ? rest : rest.slice(0, end)).trim();
        return scalar === '' ? null : { scalar };
    };

    const literals = new Map<string, { scalar: string } | { objectBody: string } | { arrayBody: string } | null>();
    const exportedLiteral = (
        name: string
    ): { scalar: string } | { objectBody: string } | { arrayBody: string } | null => {
        if (!literals.has(name)) {
            const path = importedFilePath(name);
            literals.set(name, path === null ? null : readExportedLiteral(path, name));
        }
        return literals.get(name) ?? null;
    };

    const tableMember = (base: string, member: string): string | null => {
        const literal = exportedLiteral(base);
        if (literal === null || !('objectBody' in literal)) {
            return null;
        }
        return new RegExp(String.raw`\b${member}\s*:\s*'([\w-]+)'`).exec(literal.objectBody)?.[1] ?? null;
    };

    const number = (expression: string): number | null => {
        const match = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\[(\d+)\])?$/.exec(expression);
        if (match === null) {
            return null;
        }
        const parts = match[1]!.split('.');
        const tupleIndex = match[2] === undefined ? null : Number(match[2]);
        const literal = exportedLiteral(parts[0]!);
        if (literal === null) {
            return null;
        }
        let current: string;
        if (parts.length === 1 && tupleIndex === null) {
            if (!('scalar' in literal)) {
                return null;
            }
            current = literal.scalar;
        } else {
            if ('scalar' in literal) {
                return null;
            }
            current = 'objectBody' in literal ? literal.objectBody : literal.arrayBody;
            for (const member of parts.slice(1)) {
                if (!current.startsWith('{') || !current.endsWith('}')) {
                    return null;
                }
                const next = readObjectMember(current, member);
                if (next === null) {
                    return null;
                }
                current = next;
            }
            if (tupleIndex !== null) {
                if (!current.startsWith('[') || !current.endsWith(']')) {
                    return null;
                }
                const element = readTupleElement(current, tupleIndex);
                if (element === null) {
                    return null;
                }
                current = element;
            }
        }
        if (!new RegExp(`^${SEPARATED_NUMBER}$`).test(current)) {
            return null;
        }
        return Number(current.replaceAll('_', ''));
    };

    const string = (name: string): string | null => {
        const literal = exportedLiteral(name);
        if (literal === null || !('scalar' in literal)) {
            return null;
        }
        return /^(['"])([\w-]+)\1$/.exec(literal.scalar)?.[2] ?? null;
    };

    return { importedFilePath, string, tableMember, number };
}

/** One knob bound: a numeric literal, or an imported constant the panel references. */
function readNumericBound(attribute: string | null, references: ImportedReferences): number | null {
    if (attribute === null) {
        return null;
    }
    const expression = /^\{([\S\s]*)\}$/.exec(attribute)?.[1]?.trim();
    if (expression === undefined) {
        // A quoted bound names no number this census can read.
        return null;
    }
    if (new RegExp(`^${SEPARATED_NUMBER}$`).test(expression)) {
        return Number(expression.replaceAll('_', ''));
    }
    return references.number(expression);
}

/**
 * The parameter id a binding expression names, if it names one literally.
 *
 * Reading the id from a *named attribute* rather than from anywhere in the tag
 * is load-bearing, and an earlier revision got it wrong. A knob element can
 * carry two writes — `onAutoChange={(auto) => setParam('attackAuto', auto)}`
 * and `onChange={(v) => setParam('attack', v)}` — and a tag-wide scan attributed
 * the knob's 0..100 travel to `attackAuto`, whose declared range is the 0..1 of
 * a boolean. That reported two disagreements that do not exist. The auto toggle
 * is not a knob and has no travel; only the value binding does.
 *
 * ## The id is not always the first argument
 *
 * An earlier revision anchored the call form to `…Param(` immediately followed
 * by the literal, which silently excluded every panel that passes a device id
 * first. `ToasterPanel.tsx:618-656` writes
 * `setToasterKitParam(deviceId, 'swing', value)` and `LevainPanel.tsx:313-321`
 * writes `setLevainParamWithAudio(deviceId, 'masterGain', value)` — four
 * kit-scoped Toaster knobs and Levain's master, all with numeric bounds, all
 * invisible. So the literal is now taken from **any** argument position.
 *
 * The safety condition for widening it is `exactly one` string literal in the
 * argument list. `setBacteriaBandParamWithAudio(deviceId, bandIndex, 'chorusFeedback', value)`
 * still resolves unambiguously; a call carrying two literals resolves to
 * nothing rather than to a coin flip, and lands in the unbound count where it
 * can be seen.
 *
 * ## The id may arrive as a table member, not a literal
 *
 * Gluten and Crust name their ids through imported id tables —
 * `param={GLUTEN_PARAM_IDS.threshold}` (`GlutenPanel.tsx:910`) and
 * `param={CRUST_PARAM_IDS.lookahead}` (`CrustTimingSection.tsx`). The
 * reference is followed into the table file (`GlutenParamIds.ts`,
 * `CrustParamIds.ts`), the same way a numeric bound is followed into
 * `#/utils/audioSpectrum`. The safety condition carries over unchanged: a call
 * form resolves only when literals and table members together yield **exactly
 * one** candidate id, and a member expression whose base is not an imported
 * table (`patch.satDrive`, `preset.tpCeiling`) resolves to nothing at all, so a
 * local field can never be misread as a parameter id.
 *
 * ## The id may arrive through a panel action
 *
 * Grand Boule's panels bind writes as `onChange={panel.actions.setLidPosition}`;
 * splitting the panel into sections moved the literal id out of the TSX and into
 * the action's `paramId: 'lidPosition'` member. A whole-attribute action
 * reference is followed into the panel's declared actions module and resolves
 * only that explicit literal. Actions that name their parameter only in their
 * own names (`setMasterGain`) stay unbound rather than guessed.
 */
function readBoundParamId(
    expression: string | null,
    references: ImportedReferences,
    actionParamIds: ReadonlyMap<string, string>
): string | null {
    if (expression === null) {
        return null;
    }
    const bare = /^["']([\w-]+)["']$/.exec(expression) ?? /^\{\s*["']([\w-]+)["']\s*\}$/.exec(expression);
    if (bare !== null) {
        return bare[1]!;
    }

    // A member reference into an imported id table, as a whole attribute value.
    const memberAttribute = /^\{\s*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\}$/.exec(expression);
    if (memberAttribute !== null) {
        return references.tableMember(memberAttribute[1]!, memberAttribute[2]!);
    }

    // A handler reference into a panel action object, as a whole attribute value.
    const actionAttribute = /^\{\s*[\w$.]*\.actions\.([A-Za-z_$][\w$]*)\s*\}$/.exec(expression);
    if (actionAttribute !== null) {
        return actionParamIds.get(actionAttribute[1]!) ?? null;
    }

    // A `set…Param…(` / `update…Param…(` / `on…Param…(` call, or Crumbs'
    // `onStackChange`. `setGrandBouleMasterGain(…)` deliberately does not match:
    // its parameter id lives in the *function name*, not in any argument, so
    // there is no literal to read and pretending otherwise would invent one.
    const callSite = /\b(?:set|update|on)\w*(?:[Pp]aram\w*|StackChange)\(/.exec(expression);
    if (callSite !== null) {
        const args = readParenthesised(expression, callSite.index + callSite[0].length - 1);
        const literals = [...args.matchAll(/(?<![\w$])['"]([\w-]+)['"]/g)].map((hit) => hit[1]!);
        const tableMembers = [...args.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g)]
            .map((hit) => references.tableMember(hit[1]!, hit[2]!))
            .filter((id): id is string => id !== null);
        const candidates = [...literals, ...tableMembers];
        if (candidates.length === 1) {
            return candidates[0]!;
        }
    }

    // An object-argument write. Two shapes occur and they mean opposite things:
    // Crumbs' `onStackChange({ stackCount: v })` names the parameter with the
    // *key*, while Proof's `onPatchChange({ key: 'imgMonoBassFreq', value })`
    // names it with the key's *value*. Reading the key name in both cases is
    // what produced the phantom `byParam` entry `"key"` — an id no descriptor
    // declares, invisible to `compared` and to the per-device gap pins.
    //
    // Anchored to a write-call name (`onPatchChange`, `handlePatchChange`,
    // `set…`/`update…` and kin), not to any parenthesised object in the handler:
    // Proof's linked macros open with a pure helper call
    // (`getLinkedBandValues({ values: … })`) before the write, and an unanchored
    // scan resolved its first argument key as the bound id — a phantom `values`
    // binding that also hid the real `onPatchChange` key from the census.
    const objectArgument = /\b(?:set|update|on|handle)\w*\(\s*\{\s*(\w+)\s*:\s*(?:'([\w-]+)')?/.exec(expression);
    if (objectArgument !== null) {
        const keyName = objectArgument[1]!;
        const keyValue = objectArgument[2];
        if (['key', 'param', 'paramId', 'id'].includes(keyName)) {
            return keyValue ?? null;
        }
        return keyName;
    }
    return null;
}

function readParenthesised(source: string, openIndex: number): string {
    return readDelimited(source, openIndex, '(', ')');
}

// ── The population, and how each device binds a knob to a parameter ────────

/**
 * The JSX attributes a panel may use to say which parameter a knob drives, in
 * the order they are tried.
 *
 * **The variance is the finding.** There is no single place knob travel lives
 * and no single way a control names its parameter. Five spellings are in use
 * across eleven hand-written panels, and all five are load-bearing today:
 *
 *   - `param={GLUTEN_PARAM_IDS.threshold}`          Gluten (`GlutenPanel.tsx:910`) —
 *                                                  a table member since the constants
 *                                                  campaign; read through
 *                                                  `readImportedReferences`. Crust
 *                                                  spells it the same way
 *   - `paramId="distMix"`                          Fermenter (`EffectKnobs.tsx`)
 *   - `k="mix"`                                    Bacteria (`BacteriaPanel.tsx:552`)
 *   - `onChange={(v) => setParam('damping', v)}`   Crumbs, ProofChamber
 *   - `onChange={panel.actions.setLidPosition}`    Grand Boule
 *                                                  (`GrandBoulePanelSections.tsx:90`) —
 *                                                  the id is the action's explicit
 *                                                  `paramId` literal
 *
 * Recorded rather than normalised: normalising is a refactor of eleven panels,
 * and this census has to be able to run *before* that refactor rather than as
 * its reward. The list is deliberately not "any attribute holding a string" —
 * `id=` and `key=` mean something else on most elements, and accepting them
 * globally bound knobs to the wrong parameter.
 *
 * `onChange` is read last because a control can carry two writes: an auto
 * toggle beside its value, as in `onAutoChange={(auto) => …}` alongside
 * `onChange={(v) => …}`. The toggle is not a knob and has no travel.
 */
const BINDING_ATTRIBUTES = ['param', 'paramId', 'k', 'onChange'] as const;

/**
 * A device with a hand-written panel: where its controls live, and how its
 * panel's vocabulary becomes descriptor ids.
 *
 * `translation` is read from source rather than imported, for the same reason
 * `descriptorEngineParamWeld` reads the worklet tables from source: importing
 * `ProofChamberState.ts` from an Arrangement spec is a deep cross-module import
 * into `models/`, which `deps:validate` forbids.
 */
type PanelBinding = {
    readonly presentationRoot: string;
    /**
     * Actions module whose `paramId` members name the writes its panels bind as
     * `panel.actions.setX`. Only an explicit literal resolves.
     */
    readonly actionSource?: string;
    /**
     * Model table whose `knob(...)` rows render through one generic element and
     * carry their bounds only in data, naming per-processor parameters rather
     * than device descriptor parameters, so they remain unbound.
     */
    readonly unboundKnobTableSource?: string;
    /**
     * Typed table whose rows are keyed by parameter id and carry the bounds of
     * knobs drawn through one generic element.
     */
    readonly knobTableSource?: string;
    readonly translation:
        | { readonly kind: 'identity' }
        | { readonly kind: 'table'; readonly source: string }
        | { readonly kind: 'proof'; readonly source: string; readonly panel: string };
};

// Rows of this table are rendered per-processor knobs whose ids are not device
// descriptor parameters.
const YEAST_PROCESSOR_KNOB_TABLE = 'src/modules/Yeast/models/ProcessorScalarControls.ts';

const PANEL_BINDINGS: Readonly<Record<string, PanelBinding>> = {
    'builtin-crumbs': {
        presentationRoot: 'src/modules/Crumbs/presentations',
        translation: { kind: 'identity' },
    },
    'dutch-oven': {
        presentationRoot: 'src/modules/ProofChamber/presentations',
        // The panel speaks camelCase and the descriptor speaks the Rust
        // snake_case (`shimmerAmount` → `shimmer_amount`, `earlyLateBalance` →
        // `early_late`); `ProofChamberPanel.setParam` performs the translation
        // through this same table before it calls `setDeviceParameter`
        // (`ProofChamberPanel.tsx:227-240`).
        translation: { kind: 'table', source: 'src/modules/ProofChamber/models/ProofChamberState.ts' },
    },
    'native-scoring': {
        presentationRoot: 'src/modules/Tuner/presentations',
        translation: { kind: 'identity' },
    },
    fermenter: {
        presentationRoot: 'src/modules/Fermenter/presentations',
        translation: { kind: 'identity' },
    },
    toaster: {
        presentationRoot: 'src/modules/Toaster/presentations',
        translation: { kind: 'identity' },
    },
    levain: {
        presentationRoot: 'src/modules/Levain/presentations',
        translation: { kind: 'identity' },
    },
    gluten: {
        presentationRoot: 'src/modules/Gluten/presentations',
        translation: { kind: 'identity' },
    },
    bacteria: {
        presentationRoot: 'src/modules/Bacteria/presentations',
        knobTableSource: 'src/modules/Bacteria/presentations/helpers/bacteriaBandKnobs.ts',
        translation: { kind: 'identity' },
    },
    grinder: {
        presentationRoot: 'src/modules/Grinder/presentations',
        translation: { kind: 'identity' },
    },
    proof: {
        presentationRoot: 'src/modules/Proof/presentations',
        // Proof's descriptor ids are the Rust snake_case ones; its panel writes
        // camelCase patch keys. The general bridge translates its scalars in a
        // switch, and the ceiling gesture names its parameter in the action.
        translation: {
            kind: 'proof',
            source: 'src/modules/Proof/useCases/proofParamBridge/setProofParamWithPatch.ts',
            panel: 'src/modules/Proof/presentations/views/ProofPanel.tsx',
        },
    },
    yeast: {
        presentationRoot: 'src/modules/Yeast/presentations',
        unboundKnobTableSource: YEAST_PROCESSOR_KNOB_TABLE,
        translation: { kind: 'identity' },
    },
    crust: {
        presentationRoot: 'src/modules/Crust/presentations',
        translation: { kind: 'identity' },
    },
    'grand-boule': {
        presentationRoot: 'src/modules/GrandBoule/presentations',
        actionSource: 'src/modules/GrandBoule/presentations/views/grandBoulePanelActions.ts',
        translation: { kind: 'identity' },
    },
};

function readTranslationTable(source: string): ReadonlyMap<string, string> {
    const text = stripComments(readFileSync(join(REPO_ROOT, source), 'utf8'));
    const declaration = text.indexOf('const PARAM_MAP');
    if (declaration === -1) {
        return new Map();
    }
    const block = readBraced(text, text.indexOf('{', declaration));
    const entry = /([A-Za-z_]\w*)\s*:\s*'([\w-]+)'/g;
    return new Map([...block.matchAll(entry)].map((match) => [match[1]!, match[2]!]));
}

/** Read the general Proof bridge's `case 'panelKey': return { name: 'engine_key', … }` arms. */
function readTranslationSwitch(source: string): Map<string, string> {
    const text = stripComments(readFileSync(join(REPO_ROOT, source), 'utf8')).replaceAll(/\s+/g, ' ');
    const arm = /case '([\w-]+)': return \{ name: '([\w-]+)'/g;
    return new Map([...text.matchAll(arm)].map((match) => [match[1]!, match[2]!]));
}

function readProofCeilingDispatch(text: string): string | null {
    const source = ts.createSourceFile('ProofPanel.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function directArrow(statements: readonly ts.Statement[], name: string): ts.ArrowFunction | undefined {
        for (const statement of statements) {
            if (!ts.isVariableStatement(statement)) {
                continue;
            }
            for (const declaration of statement.declarationList.declarations) {
                if (
                    ts.isIdentifier(declaration.name) &&
                    declaration.name.text === name &&
                    declaration.initializer &&
                    ts.isArrowFunction(declaration.initializer)
                ) {
                    return declaration.initializer;
                }
            }
        }
        return undefined;
    }

    const panel = directArrow(source.statements, 'ProofPanel');
    if (!panel || !ts.isBlock(panel.body)) {
        return null;
    }
    const handler = directArrow(panel.body.statements, 'handlePatchChange');
    if (!handler || !ts.isBlock(handler.body)) {
        return null;
    }
    function hasConnection(node: ts.Node): boolean {
        if (
            ts.isJsxAttribute(node) &&
            ts.isJsxAttributes(node.parent) &&
            (ts.isJsxSelfClosingElement(node.parent.parent) || ts.isJsxOpeningElement(node.parent.parent)) &&
            node.parent.parent.tagName.getText(source) === 'ProofSectionContent' &&
            node.name.getText(source) === 'onPatchChange' &&
            node.initializer &&
            ts.isJsxExpression(node.initializer) &&
            node.initializer.expression?.getText(source) === 'handlePatchChange'
        ) {
            return true;
        }
        return ts.forEachChild(node, hasConnection) ?? false;
    }
    if (
        !panel.body.statements.some(
            (statement) =>
                ts.isReturnStatement(statement) && statement.expression && hasConnection(statement.expression)
        )
    ) {
        return null;
    }
    const settlement = handler.body.statements.find(
        (statement) =>
            ts.isExpressionStatement(statement) &&
            ts.isCallExpression(statement.expression) &&
            ts.isIdentifier(statement.expression.expression) &&
            statement.expression.expression.text === 'afterCeilingSettlement'
    );
    if (!settlement || !ts.isExpressionStatement(settlement) || !ts.isCallExpression(settlement.expression)) {
        return null;
    }
    const callback = settlement.expression.arguments[0];
    if (!callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) {
        return null;
    }
    const branch = callback.body.statements.find(
        (statement) =>
            ts.isIfStatement(statement) && statement.expression.getText(source) === "edit.key === 'limCeiling'"
    );
    if (!branch || !ts.isIfStatement(branch) || !ts.isBlock(branch.thenStatement)) {
        return null;
    }
    for (const statement of branch.thenStatement.statements) {
        if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) {
            continue;
        }
        const call = statement.expression;
        if (
            ts.isPropertyAccessExpression(call.expression) &&
            ts.isIdentifier(call.expression.expression) &&
            call.expression.name.text === 'change' &&
            call.arguments[0]?.getText(source) === 'deviceId' &&
            call.arguments[1]?.getText(source) === 'edit.value'
        ) {
            return call.expression.expression.text;
        }
    }
    return null;
}

/** Follow the panel's ceiling dispatch to its owning action. */
function readProofCeilingTranslation(panel: string): { key: string; parameterId: string } | null {
    const panelFile = join(REPO_ROOT, panel);
    const text = stripComments(readFileSync(panelFile, 'utf8'));
    const name = readProofCeilingDispatch(text);
    if (!name) {
        return null;
    }
    const gestureFile = readImportedReferences(panelFile).importedFilePath(name);
    if (gestureFile === null) {
        return null;
    }
    const gesture = stripComments(readFileSync(gestureFile, 'utf8'));
    const flat = gesture.replaceAll(/\s+/g, ' ');
    const binding = new RegExp(`export const ${name} = new ProofLimiterControl\\(\\s*'limCeiling',\\s*(\\w+),`).exec(
        flat
    );
    const method = /private async commitParameter\s*\(/.exec(gesture);
    if (!method) {
        return null;
    }
    const commit = readBraced(gesture, gesture.indexOf('{', method.index)).replaceAll(/\s+/g, ' ');
    const action =
        /\bexecuteUserAppAction\( \{ type: 'setDeviceParameter', payload: \{ deviceId, paramId: this\.parameterId,/.test(
            commit
        );
    const parameter = binding?.[1];
    if (!action || !parameter || !/private readonly parameterId: string/.test(flat)) {
        return null;
    }
    const parameterId = readImportedReferences(gestureFile).string(parameter);
    return parameterId === null ? null : { key: 'limCeiling', parameterId };
}

const proofPanelText = () =>
    stripComments(readFileSync(join(REPO_ROOT, 'src/modules/Proof/presentations/views/ProofPanel.tsx'), 'utf8'));

it('reads the actual ceiling dispatch', () => {
    expect(readProofCeilingDispatch(proofPanelText())).toBe('proofLimiterCeiling');
});

it.each([
    [
        'inner guard',
        (text: string) =>
            text.replace('proofLimiterCeiling.change(', "if (edit.key === 'limLookahead') proofLimiterCeiling.change("),
    ],
    [
        'outer guard',
        (text: string) =>
            text
                .replace(
                    "if (edit.key === 'limCeiling') {",
                    "if (edit.key === 'limLookahead') { if (edit.key === 'limCeiling') {"
                )
                .replace("} else if (edit.key === 'limLookahead')", "} } else if (edit.key === 'limLookahead')"),
    ],
    [
        'disconnected helper',
        (text: string) =>
            text.replace('proofLimiterCeiling.change(', 'const disconnected = () => proofLimiterCeiling.change('),
    ],
])('rejects a ceiling dispatch behind a %s', (_name, mutate) => {
    const panel = proofPanelText();
    const changed = mutate(panel);
    expect(changed).not.toBe(panel);
    expect(readProofCeilingDispatch(changed)).toBeNull();
});

it('rejects a disconnected same-name handler outside ProofPanel', () => {
    const panel = proofPanelText();
    const disconnectedPanel = panel.replace('const handlePatchChange:', 'const disconnectedPatchChange:');
    const changed = `${disconnectedPanel}
const handlePatchChange = (edit) => { afterCeilingSettlement(() => { if (edit.key === 'limCeiling') { proofLimiterCeiling.change(deviceId, edit.value); } }); };`;
    expect(changed).not.toBe(panel);
    expect(readProofCeilingDispatch(changed)).toBeNull();
});

it('rejects a handler connected only to an unrelated element', () => {
    const panel = proofPanelText();
    const changed = panel
        .replace('<ProofSectionContent', '<div onPatchChange={handlePatchChange} /><ProofSectionContent')
        .replace('onPatchChange={handlePatchChange}\n', 'onPatchChange={disconnectedPatchChange}\n');
    expect(changed).not.toBe(panel);
    expect(readProofCeilingDispatch(changed)).toBeNull();
});

// ── Leg 2: knob travel ─────────────────────────────────────────────────────

type KnobTravel = {
    readonly paramId: string;
    readonly min: number;
    readonly max: number;
    readonly at: string;
};

/**
 * The descriptor id each panel action names explicitly.
 *
 * Grand Boule's panels bind writes as `onChange={panel.actions.setX}`. The
 * refactor that split the panel kept each write literal in the action module,
 * inside a `paramId: '…'` object member. Reading only that member keeps the
 * census's rule: an id is bound only where the source states it literally;
 * actions that name their parameter only in their own names stay unbound. The
 * action properties are flat arrows, so each body ends where the next begins.
 */
function readActionParamIds(source: string): ReadonlyMap<string, string> {
    const text = stripComments(readFileSync(join(REPO_ROOT, source), 'utf8'));
    const properties = [...text.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:\s*\(/gm)];
    const ids = new Map<string, string>();
    for (const [index, property] of properties.entries()) {
        const end = properties[index + 1]?.index ?? text.length;
        const body = text.slice(property.index, end);
        const id = /\bparamId\s*:\s*['"]([\w-]+)['"]/.exec(body)?.[1];
        if (id !== undefined) {
            ids.set(property[1]!, id);
        }
    }
    return ids;
}

/** Knob elements in one file that carry both numeric bounds and a literal id. */
function readKnobsFromFile(
    file: string,
    actionParamIds: ReadonlyMap<string, string>
): {
    bound: KnobTravel[];
    unbound: number;
} {
    const source = stripComments(readFileSync(file, 'utf8'));
    const references = readImportedReferences(file);
    const bound: KnobTravel[] = [];
    let unbound = 0;
    const tagStart = /<([A-Z]\w*)/g;
    let match = tagStart.exec(source);
    while (match !== null) {
        const tag = readTag(source, match.index);
        if (tag !== null) {
            const min = readNumericBound(readAttribute(tag, 'min'), references);
            const max = readNumericBound(readAttribute(tag, 'max'), references);
            if (min !== null && max !== null) {
                let paramId: string | null = null;
                for (const attribute of BINDING_ATTRIBUTES) {
                    paramId = readBoundParamId(readAttribute(tag, attribute), references, actionParamIds);
                    if (paramId !== null) {
                        break;
                    }
                }
                if (paramId === null) {
                    unbound++;
                } else {
                    bound.push({
                        paramId,
                        min,
                        max,
                        at: `${file.slice(REPO_ROOT.length + 1)}:${source.slice(0, match.index).split('\n').length}`,
                    });
                }
            }
        }
        match = tagStart.exec(source);
    }
    return { bound, unbound };
}

function buildPanelTranslator(binding: PanelBinding): (id: string) => string {
    if (binding.translation.kind === 'identity') {
        return (id) => id;
    }
    if (binding.translation.kind === 'proof') {
        const table = readTranslationSwitch(binding.translation.source);
        const ceiling = readProofCeilingTranslation(binding.translation.panel);
        if (ceiling) {
            table.set(ceiling.key, ceiling.parameterId);
        }
        return (id) => table.get(id) ?? id;
    }
    const table = readTranslationTable(binding.translation.source);
    return (id) => table.get(id) ?? id;
}

/**
 * Counts the `knob(...)` rows of a model table whose bounds live only in data.
 * They stay in the unbound census because a generic element renders them and
 * their ids name per-processor parameters, not device descriptor parameters.
 */
function readUnboundKnobTableCount(source: string): number {
    const text = stripComments(readFileSync(join(REPO_ROOT, source), 'utf8'));
    return [...text.matchAll(/^[ \t]+knob\(\s*'/gm)].length;
}

/**
 * The knobs a typed table declares, one per `id: { min, max, … }` row. A row
 * whose bounds cannot be read counts as unbound, so it cannot leave unseen.
 */
function readKnobTable(table: string): { bound: KnobTravel[]; unbound: number } {
    const file = join(REPO_ROOT, table);
    const source = stripComments(readFileSync(file, 'utf8'));
    const references = readImportedReferences(file);
    const bound: KnobTravel[] = [];
    let unbound = 0;
    for (const row of source.matchAll(/^ {4}(\w+): \{/gm)) {
        const body = readBraced(source, row.index + row[0].length - 1);
        const min = readNumericBound(`{${/\bmin: ([\w.-]+)/.exec(body)?.[1] ?? ''}}`, references);
        const max = readNumericBound(`{${/\bmax: ([\w.-]+)/.exec(body)?.[1] ?? ''}}`, references);
        if (min === null || max === null) {
            unbound++;
            continue;
        }
        const line = source.slice(0, row.index).split('\n').length;
        bound.push({ paramId: row[1]!, min, max, at: `${table}:${line}` });
    }
    return { bound, unbound };
}

function readPanelKnobs(deviceId: string): { byParam: ReadonlyMap<string, KnobTravel[]>; unbound: number } {
    const binding = PANEL_BINDINGS[deviceId]!;
    const translate = buildPanelTranslator(binding);
    const actionParamIds =
        binding.actionSource === undefined ? new Map<string, string>() : readActionParamIds(binding.actionSource);

    const byParam = new Map<string, KnobTravel[]>();
    let unbound = 0;
    const reads = collectTsx(join(REPO_ROOT, binding.presentationRoot)).map((file) =>
        readKnobsFromFile(file, actionParamIds)
    );
    if (binding.knobTableSource !== undefined) {
        reads.push(readKnobTable(binding.knobTableSource));
    }
    for (const read of reads) {
        unbound += read.unbound;
        for (const knob of read.bound) {
            const id = translate(knob.paramId);
            const existing = byParam.get(id);
            if (existing === undefined) {
                byParam.set(id, [{ ...knob, paramId: id }]);
                continue;
            }
            existing.push({ ...knob, paramId: id });
        }
    }
    if (binding.unboundKnobTableSource !== undefined) {
        unbound += readUnboundKnobTableCount(binding.unboundKnobTableSource);
    }
    return { byParam, unbound };
}

// ── Leg 3: the engine clamp ────────────────────────────────────────────────

/**
 * Where each device's `set_param` arms live.
 *
 * Directories, not file lists, so a sub-processor added beside an existing one
 * is picked up without an edit here. Unioned per device rather than split by
 * exclusive-dispatch alternative the way `descriptorEngineParamWeld` splits Dutch
 * Oven's: that split exists to stop one algorithm vouching for another's
 * *coverage*, and the question here is different — a clamp found anywhere on the
 * path is a real bound the value meets. Where two alternatives clamp the same
 * name differently the scanner refuses to guess (see `contested` below) rather
 * than picking one.
 *
 * `null` means the device has no Rust engine at all, so leg 3 does not exist for
 * it — not that it was skipped. Yeast is a MIDI FX rack implemented entirely in
 * TypeScript (see the device table in `CLAUDE.md`).
 */
const ENGINE_SOURCES: Readonly<Record<string, string | null>> = {
    'builtin-crumbs': 'crates/daw-dsp/src/crumbs',
    'dutch-oven': 'crates/proof-chamber/src',
    'native-scoring': 'crates/scoring/src',
    fermenter: 'crates/daw-dsp/src/fermenter',
    toaster: 'crates/daw-dsp/src/toaster',
    levain: 'crates/daw-dsp/src/levain',
    gluten: 'crates/daw-dsp/src/gluten',
    bacteria: 'crates/daw-dsp/src/bacteria',
    grinder: 'crates/daw-dsp/src/grinder',
    proof: 'crates/daw-dsp/src/proof',
    crust: 'crates/daw-dsp/src/crust',
    'grand-boule': 'crates/daw-dsp/src/grand_boule',
    yeast: null,
};

type CalleeClampProvider = {
    readonly paramName: string;
    readonly dispatcherSource: string;
    readonly dispatcherFunctionName: string;
    readonly dispatcherReceiverName: string;
    readonly source: string;
    readonly functionName: string;
    readonly valueName: string;
};

/**
 * Explicit one-hop providers for dispatcher arms whose bound moved into a
 * named setter. The mapping prevents a generic same-name search from letting
 * an unrelated callee vouch for a parameter.
 */
const CALLEE_CLAMP_PROVIDERS: Readonly<Record<string, readonly CalleeClampProvider[]>> = {
    gluten: [
        {
            paramName: 'sc_hpf_freq',
            dispatcherSource: 'crates/daw-dsp/src/gluten/engine.rs',
            dispatcherFunctionName: 'set_param',
            dispatcherReceiverName: 'sidechain',
            source: 'crates/daw-dsp/src/gluten/sidechain.rs',
            functionName: 'set_hpf_freq',
            valueName: 'frequency',
        },
        {
            paramName: 'sc_lpf_freq',
            dispatcherSource: 'crates/daw-dsp/src/gluten/engine.rs',
            dispatcherFunctionName: 'set_param',
            dispatcherReceiverName: 'sidechain',
            source: 'crates/daw-dsp/src/gluten/sidechain.rs',
            functionName: 'set_lpf_freq',
            valueName: 'frequency',
        },
    ],
};

function collectRust(path: string, out: string[] = []): string[] {
    for (const entry of readdirSync(path)) {
        const full = join(path, entry);
        if (statSync(full).isDirectory()) {
            collectRust(full, out);
            continue;
        }
        if (entry.endsWith('.rs')) {
            out.push(full);
        }
    }
    return out;
}

/** Bodies of every function whose name mentions a parameter, as `descriptorEngineParamWeld` reads them. */
function readParamFunctionBodies(source: string): string[] {
    const bodies: string[] = [];
    const signature = /\bfn\s+([A-Za-z_]\w*param\w*)\s*(?:<[^>]*>)?\s*\(/gi;
    let match = signature.exec(source);
    while (match !== null) {
        const openIndex = source.indexOf('{', match.index + match[0].length);
        if (openIndex !== -1) {
            bodies.push(readBraced(source, openIndex));
        }
        match = signature.exec(source);
    }
    return bodies;
}

/**
 * One clamp bound: a numeric literal, or an imported numeric const. The
 * literal branch keeps the separator-free `NUMBER` the arm reader has always
 * used, so a separated inline literal (`crust`'s `1_000.0`) stays a gap
 * exactly as before this reader learned about consts; a *const's* value
 * parses with `RUST_NUMBER`, whose separators are legal there.
 */
function readRustBound(bound: string, references: RustConstReferences): number | null {
    if (new RegExp(`^${NUMBER}$`).test(bound)) {
        return Number(bound);
    }
    return references.number(bound);
}

type Clamp = readonly [number, number];

/**
 * Two-sided numeric clamps, per match-arm name.
 *
 * The body is split at each arm header (`"a" | "b" => …`) and the segment up to
 * the next header is searched for `value.clamp(lit, lit)`, optionally preceded
 * by a cast. Segmenting rather than searching backwards from each `clamp` is
 * what stops a multi-statement arm attributing its neighbour's bound.
 *
 * An arm element and a bound may each be an imported const — `DECAY =>` or
 * `value.clamp(THRESHOLD_MIN_DB, THRESHOLD_MAX_DB)` — since the
 * shared-constants campaign; those resolve through
 * `readRustConstReferences`, and the census claims exactly what the defining
 * module wrote down. The campaign's consts restated the literals verbatim
 * (`THRESHOLD_MIN_DB` is the old `-60.0`), so resolution restores the
 * pre-campaign derivation rather than widening it.
 *
 * Shapes deliberately NOT read, because reading them would mean inventing an
 * endpoint or a domain — see `ENGINE_CLAMP_COVERAGE`:
 *   - one-sided `value.max(0.0)` / `.min(n)`
 *   - remapped `(value / 10.0).clamp(0.0, 1.0)` (`grinder/pedals.rs:36-38`) and
 *     `(value * 0.01).clamp(0.0, 1.0)` (`crust/engine.rs:389`), where the clamp
 *     bounds the *transformed* value and say nothing about the wire domain
 *   - bounds that are not one literal author: a function parameter
 *     (`clamped_param`'s `min`/`max`), a tuple member (`WIDTH_RANGE.0`), or a
 *     const the `use` chain does not lead to a numeric or string literal for.
 *     The old blanket refusal of named bounds survives here for `MAX_BANDS`,
 *     `MAX_BURSTS` and `MAX_VOICES`: each is defined more than once with
 *     different values in different modules (`crust/bands.rs:19` = 5 against
 *     `bacteria/engine.rs:22` = 6) and no `use` path says which one a bare
 *     name means
 */
function readClampsFromFiles(files: readonly string[]): {
    byName: ReadonlyMap<string, Clamp>;
    contested: readonly string[];
} {
    const found = new Map<string, Set<string>>();
    // One arm-name element: a string literal, or an all-caps const the campaign
    // imported (`DECAY`). All-caps only, so a `_ =>` wildcard, an enum variant
    // (`None =>`), and a local binding can never pose as a wire name.
    const armElement = String.raw`(?:"[\w-]+"|[A-Z][A-Z0-9_]*)`;
    const armHeader = new RegExp(String.raw`${armElement}(?:\s*\|\s*${armElement})*\s*=>`, 'g');
    // A cast is allowed between `value` and `.clamp`, but no arithmetic: the
    // leading `(` of `(value / 10.0)` is excluded by requiring `value` or
    // `(value as T)` immediately before the call. A bound is a numeric literal
    // or an all-caps const; an identifier that names no literal const (a
    // helper's `min`/`max` parameters) resolves to nothing and the match is
    // skipped in favour of a later, resolvable one in the same segment.
    const clamp = new RegExp(
        String.raw`(?:value|\(\s*value\s+as\s+\w+\s*\))\.clamp\(\s*(${NUMBER}|[A-Z][A-Z0-9_]*)\s*,\s*(${NUMBER}|[A-Z][A-Z0-9_]*)\s*\)`,
        'g'
    );

    for (const file of files) {
        const references = readRustConstReferences(file);
        for (const body of readParamFunctionBodies(stripComments(readFileSync(file, 'utf8')))) {
            const flattened = body.replaceAll(/\s+/g, ' ');
            const headers = [...flattened.matchAll(armHeader)];
            for (const [index, header] of headers.entries()) {
                const start = header.index + header[0].length;
                const end = headers[index + 1]?.index ?? flattened.length;
                const segment = flattened.slice(start, end);
                clamp.lastIndex = 0;
                let hit = clamp.exec(segment);
                while (hit !== null) {
                    const min = readRustBound(hit[1]!, references);
                    const max = readRustBound(hit[2]!, references);
                    if (min !== null && max !== null) {
                        const names = [...header[0].matchAll(/"([\w-]+)"|([A-Z][A-Z0-9_]*)/g)]
                            .map((element) => element[1] ?? references.wireName(element[2]!))
                            .filter((name): name is string => name !== null);
                        for (const name of names) {
                            const spans = found.get(name) ?? new Set<string>();
                            spans.add(`${min},${max}`);
                            found.set(name, spans);
                        }
                        break;
                    }
                    hit = clamp.exec(segment);
                }
            }
        }
    }

    const byName = new Map<string, Clamp>();
    const contested: string[] = [];
    for (const [name, spans] of found) {
        if (spans.size > 1) {
            contested.push(name);
            continue;
        }
        const [min, max] = [...spans][0]!.split(',');
        byName.set(name, [Number(min), Number(max)]);
    }
    return { byName, contested };
}

type NamedFunction = {
    readonly body: string;
    readonly parameterNames: readonly string[];
};

function readNamedFunction(source: string, functionName: string): NamedFunction | null {
    const signature = new RegExp(String.raw`\bfn\s+${functionName}\s*\(([^)]*)\)`);
    const match = signature.exec(source);
    if (match === null) {
        return null;
    }
    const openIndex = source.indexOf('{', match.index + match[0].length);
    if (openIndex === -1) {
        return null;
    }
    const parameterNames = match[1]!
        .split(',')
        .map((parameter) => parameter.trim())
        .filter((parameter) => parameter !== '' && !parameter.includes('self'))
        .map((parameter) => /^([A-Za-z_]\w*)\s*:/.exec(parameter)?.[1] ?? '');
    if (parameterNames.includes('')) {
        return null;
    }
    return { body: readBraced(source, openIndex), parameterNames };
}

function dispatcherArmPassesRawValue(provider: CalleeClampProvider, valueParameterIndex: number): boolean {
    const sourcePath = join(REPO_ROOT, provider.dispatcherSource);
    if (!existsSync(sourcePath)) {
        return false;
    }
    const source = stripComments(readFileSync(sourcePath, 'utf8'));
    const dispatcher = readNamedFunction(source, provider.dispatcherFunctionName);
    if (dispatcher === null) {
        return false;
    }
    const flattened = dispatcher.body.replaceAll(/\s+/g, ' ');
    const armHeader = /"([\w-]+)"((?:\s*\|\s*"[\w-]+")*)\s*=>/g;
    const headers = [...flattened.matchAll(armHeader)];
    const headerIndex = headers.findIndex((header) => {
        const names = [header[1]!, ...[...header[2]!.matchAll(/"([\w-]+)"/g)].map((alt) => alt[1]!)];
        return names.includes(provider.paramName);
    });
    if (headerIndex === -1) {
        return false;
    }
    const header = headers[headerIndex]!;
    const start = header.index + header[0].length;
    const end = headers[headerIndex + 1]?.index ?? flattened.length;
    const arm = flattened.slice(start, end);
    const call = new RegExp(
        String.raw`\b${provider.dispatcherReceiverName}\.${provider.functionName}\s*\(([^)]*)\)`
    ).exec(arm);
    if (call === null) {
        return false;
    }
    const argumentsByPosition = call[1]!.split(',').map((argument) => argument.trim());
    return argumentsByPosition[valueParameterIndex] === 'value';
}

function readCalleeClamp(provider: CalleeClampProvider): Clamp | null {
    const sourcePath = join(REPO_ROOT, provider.source);
    if (!existsSync(sourcePath)) {
        return null;
    }
    const source = stripComments(readFileSync(sourcePath, 'utf8'));
    const callee = readNamedFunction(source, provider.functionName);
    const valueParameterIndex = callee?.parameterNames.indexOf(provider.valueName) ?? -1;
    if (callee === null || valueParameterIndex === -1 || !dispatcherArmPassesRawValue(provider, valueParameterIndex)) {
        return null;
    }
    const body = callee.body.replaceAll(/\s+/g, ' ');
    const clamp = new RegExp(
        String.raw`\b${provider.valueName}\.clamp\(\s*(${RUST_NUMBER})\s*,\s*(${RUST_NUMBER})\s*\)`
    ).exec(body);
    if (clamp === null) {
        return null;
    }
    return [Number(clamp[1]!.replaceAll('_', '')), Number(clamp[2]!.replaceAll('_', ''))];
}

function mergeCalleeClamps(
    deviceId: string,
    direct: { readonly byName: ReadonlyMap<string, Clamp>; readonly contested: readonly string[] }
): { byName: ReadonlyMap<string, Clamp>; contested: readonly string[] } {
    const byName = new Map(direct.byName);
    const contested = new Set(direct.contested);
    for (const provider of CALLEE_CLAMP_PROVIDERS[deviceId] ?? []) {
        const clamp = readCalleeClamp(provider);
        if (clamp === null) {
            continue;
        }
        const existing = byName.get(provider.paramName);
        if (existing !== undefined && (existing[0] !== clamp[0] || existing[1] !== clamp[1])) {
            byName.delete(provider.paramName);
            contested.add(provider.paramName);
            continue;
        }
        byName.set(provider.paramName, clamp);
    }
    return { byName, contested: [...contested].sort() };
}

/** `filterCutoff` → `filter_cutoff`, the translation every camelCase worklet performs. */
function camelToSnake(paramId: string): string {
    return paramId.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function readEngineClampsUnioned(deviceId: string): {
    byName: ReadonlyMap<string, Clamp>;
    contested: readonly string[];
} {
    const root = ENGINE_SOURCES[deviceId];
    if (root === null || root === undefined) {
        return { byName: new Map(), contested: [] };
    }
    return mergeCalleeClamps(deviceId, readClampsFromFiles(collectRust(join(REPO_ROOT, root))));
}

/**
 * A device whose `set_param` reaches several **alternatives**, only one of which
 * is live at a time, chosen by a parameter the user controls.
 *
 * Unioning arm names across such a device is wrong for exactly the reason
 * `descriptorEngineParamWeld.spec.ts:546-565` splits Dutch Oven's sources into
 * `shared` + `perEngine`: "some alternative handles this" is not the claim a
 * user's knob makes. This census made the mirror of that mistake with *values*
 * rather than names — it saw two intervals for one arm name, called the name
 * `contested`, and filed it as a derivation limit.
 *
 * **Nothing was contested.** Each interval is deterministically attributable to
 * a named topology, and the selector is itself a declared parameter. Filing it
 * as unreadable traded two representable findings for silence — and the silence
 * covered dead zones an order of magnitude larger than any row the census did
 * record. See `KNOWN_CLAMP_DISAGREEMENTS` for `gluten.ratio` and `gluten.attack`.
 *
 * `selectorParamId` is the declared parameter that picks the alternative, and it
 * is asserted to exist on the descriptor: an alternative set whose selector is
 * not a real user control would not justify per-alternative rows.
 */
type DeviceEngineSplit = {
    readonly root: string;
    readonly selectorParamId: string;
    /**
     * `sources` is a **list**, not a single path. A topology whose `set_param`
     * spans two files was previously inexpressible, and its second file fell
     * through to `shared` — where its bounds would be attributed to every
     * alternative including ones with no such arm at all.
     */
    readonly alternatives: readonly { readonly engineId: string; readonly sources: readonly string[] }[];
    /**
     * Every remaining `.rs` file under `root`, **named**.
     *
     * This is the fix for the worst failure this file has had. `sharedFiles`
     * used to be computed by *subtraction* — everything under `root` not listed
     * as an alternative — so a fifth topology added without an `ENGINE_SPLITS`
     * entry silently became a shared bound that all four existing alternatives
     * were claimed to meet. The census stayed green; changing the new file's
     * clamp then produced `gluten.ratio@opto clamp[2..12]`, naming a topology
     * whose `opto.rs` has no `ratio` arm at all. That is "one alternative
     * vouching for another" — the exact defect the split exists to prevent —
     * inverted so an *unregistered* file vouched for every alternative.
     *
     * Naming the shared set makes the partition an identity rather than a
     * difference: `alternatives ∪ shared` must equal what is on disk, exactly,
     * so a new file has to be classified before the census will run. It is the
     * same discipline `PANEL_BINDINGS` gets against `hasCustomUI`, and the same
     * remedy applied to the knob leg two rounds ago.
     */
    readonly sharedSources: readonly string[];
};

const GLUTEN = 'crates/daw-dsp/src/gluten';
const CHAMBER = 'crates/proof-chamber/src';

const ENGINE_SPLITS: Readonly<Record<string, DeviceEngineSplit>> = {
    // Four compressor topologies. `gluten/engine.rs:320-332` forwards every
    // non-global name to all four; `:456` processes through `active_topology`
    // alone, so only the selected one is audible.
    gluten: {
        root: GLUTEN,
        selectorParamId: 'topology',
        alternatives: [
            { engineId: 'vca', sources: [`${GLUTEN}/vca.rs`] },
            { engineId: 'opto', sources: [`${GLUTEN}/opto.rs`] },
            { engineId: 'fet', sources: [`${GLUTEN}/fet.rs`] },
            { engineId: 'diode', sources: [`${GLUTEN}/diode.rs`] },
        ],
        // The dispatcher and the stages every topology runs through.
        sharedSources: [
            `${GLUTEN}/detector.rs`,
            `${GLUTEN}/engine.rs`,
            `${GLUTEN}/gain_computer.rs`,
            `${GLUTEN}/lookahead.rs`,
            `${GLUTEN}/mod.rs`,
            `${GLUTEN}/oversample.rs`,
            `${GLUTEN}/params.rs`,
            `${GLUTEN}/sidechain.rs`,
            `${GLUTEN}/smoother.rs`,
            `${GLUTEN}/stereo.rs`,
        ],
    },
    // The reverb algorithms, split on the same basis and by the same file list
    // `descriptorEngineParamWeld` uses.
    'dutch-oven': {
        root: CHAMBER,
        selectorParamId: 'algorithm',
        alternatives: [
            {
                engineId: 'plate',
                sources: [
                    `${CHAMBER}/proof_chamber/chamber.rs`,
                    `${CHAMBER}/proof_chamber/mod.rs`,
                    `${CHAMBER}/proof_chamber/primitives.rs`,
                    `${CHAMBER}/proof_chamber/process.rs`,
                    `${CHAMBER}/proof_chamber/shimmer.rs`,
                    `${CHAMBER}/proof_chamber/tests.rs`,
                ],
            },
            { engineId: 'fdn', sources: [`${CHAMBER}/fdn.rs`] },
            { engineId: 'spring', sources: [`${CHAMBER}/spring.rs`] },
            { engineId: 'reverse', sources: [`${CHAMBER}/reverse.rs`] },
            { engineId: 'convolution', sources: [`${CHAMBER}/convolution.rs`] },
            { engineId: 'hybrid', sources: [`${CHAMBER}/hybrid.rs`] },
        ],
        // `lib.rs` holds the arms every algorithm sees; the rest are stages
        // shared across algorithms (`early_reflections.rs` serves plate and FDN
        // both, `vintage.rs` runs after every algorithm).
        sharedSources: [
            `${CHAMBER}/decay_curve.rs`,
            `${CHAMBER}/decay_eq.rs`,
            `${CHAMBER}/early_reflections.rs`,
            `${CHAMBER}/lib.rs`,
            `${CHAMBER}/output_stage.rs`,
            `${CHAMBER}/predelay_transition.rs`,
            `${CHAMBER}/vintage.rs`,
        ],
    },
};

type EngineClamps = {
    /** Arms every alternative sees — the dispatcher's own and the always-present stages. */
    readonly shared: ReadonlyMap<string, Clamp>;
    /** Arms an alternative owns alone. Empty for a device with no split. */
    readonly perEngine: ReadonlyMap<string, ReadonlyMap<string, Clamp>>;
    /**
     * Names still unattributable **after** the split: two files inside one
     * source group clamping the same name differently. A genuine derivation
     * limit, unlike the per-alternative case this used to be conflated with.
     */
    readonly contested: readonly string[];
    /**
     * Declared source paths that are not on disk — a renamed or deleted file
     * whose `ENGINE_SPLITS` entry was not updated.
     *
     * Collected rather than thrown. `git mv gluten/opto.rs optical.rs` used to
     * kill the spec at module load with a raw `ENOENT` and **zero tests run**,
     * so nothing named the stale entry and no assertion fired. A guarded read
     * turns that into a normal red that says which entry to fix.
     */
    readonly missingSources: readonly string[];
    /** `.rs` files on disk that no alternative and no `sharedSources` entry claims. */
    readonly undeclaredSources: readonly string[];
};

function readEngineClamps(deviceId: string): EngineClamps {
    const split = ENGINE_SPLITS[deviceId];
    if (split === undefined) {
        const unioned = readEngineClampsUnioned(deviceId);
        return {
            shared: unioned.byName,
            perEngine: new Map(),
            contested: unioned.contested,
            missingSources: [],
            undeclaredSources: [],
        };
    }

    const declared = [...split.alternatives.flatMap((alternative) => alternative.sources), ...split.sharedSources];
    const missingSources = declared.filter((source) => !existsSync(join(REPO_ROOT, source)));
    const onDisk = new Set(collectRust(join(REPO_ROOT, split.root)));
    for (const source of declared) {
        onDisk.delete(join(REPO_ROOT, source));
    }
    const undeclaredSources = [...onDisk].map((file) => file.slice(REPO_ROOT.length + 1)).sort();

    const present = (sources: readonly string[]): string[] =>
        sources.map((source) => join(REPO_ROOT, source)).filter((file) => existsSync(file));

    const shared = mergeCalleeClamps(deviceId, readClampsFromFiles(present(split.sharedSources)));
    const perEngine = new Map<string, ReadonlyMap<string, Clamp>>();
    for (const alternative of split.alternatives) {
        perEngine.set(alternative.engineId, readClampsFromFiles(present(alternative.sources)).byName);
    }
    return { shared: shared.byName, perEngine, contested: shared.contested, missingSources, undeclaredSources };
}

/**
 * Every (engineId, clamp) a write to `name` can actually meet on this device.
 *
 * `null` engineId means the clamp is shared — one bound for every alternative,
 * which is the ordinary case and the one that yields a plain three-way row.
 */
function hasPerEngineArm(engine: EngineClamps, name: string): boolean {
    for (const clamps of engine.perEngine.values()) {
        if (clamps.has(name)) {
            return true;
        }
    }
    return false;
}

function resolveClamps(engine: EngineClamps, name: string): { engineId: string | null; clamp: Clamp }[] {
    if (engine.perEngine.size === 0) {
        const shared = engine.shared.get(name);
        return shared === undefined ? [] : [{ engineId: null, clamp: shared }];
    }

    const rows: { engineId: string | null; clamp: Clamp }[] = [];
    for (const [engineId, clamps] of engine.perEngine) {
        // An alternative with no arm of its own falls back to the shared one;
        // an alternative with neither simply does not answer to the name and
        // contributes no interval rather than a guessed one.
        const own = clamps.get(name) ?? engine.shared.get(name);
        if (own !== undefined) {
            rows.push({ engineId, clamp: own });
        }
    }
    if (rows.length === 0) {
        return [];
    }

    // Collapse to one shared row when every alternative agrees, so a device
    // that merely repeats the same bound per file does not produce a row per
    // alternative and inflate the population.
    const spans = new Set(rows.map((row) => `${row.clamp[0]},${row.clamp[1]}`));
    if (spans.size === 1 && rows.length === engine.perEngine.size) {
        return [{ engineId: null, clamp: rows[0]!.clamp }];
    }
    return rows;
}

// ── The join ───────────────────────────────────────────────────────────────

type Comparison = {
    readonly deviceId: string;
    readonly paramId: string;
    readonly declared: readonly [number, number];
    readonly travel: readonly [number, number];
    /** Uniform clamp, when every alternative agrees. `null` when they do not, or when leg 3 is blind. */
    readonly clamp: Clamp | null;
    /** One entry per alternative that answers to this name, when they disagree. */
    readonly clampsByEngine: readonly { readonly engineId: string; readonly clamp: Clamp }[];
    readonly at: string;
};

/** One (device, parameter, engine) clamp that disagrees with the declared range. */
type ClampRow = {
    readonly deviceId: string;
    readonly paramId: string;
    /** `null` when the clamp is shared across every alternative. */
    readonly engineId: string | null;
    readonly declared: readonly [number, number];
    readonly clamp: Clamp;
};

type Census = {
    readonly compared: readonly Comparison[];
    readonly agree: readonly Comparison[];
    readonly disagree: readonly Comparison[];
    /** Declared parameters with no knob the scanner could bind, per device. */
    readonly noKnob: ReadonlyMap<string, readonly string[]>;
    /** Parameters bound to two knobs whose travel differs — no single actual. */
    readonly ambiguous: readonly string[];
    /** `legalSet` selectors: a set of legal values, not a span. */
    readonly notContinuous: readonly string[];
    /** Knob elements with bounds but no literal id the scanner could read. */
    readonly unboundKnobs: ReadonlyMap<string, number>;
    /**
     * Ids the scanner *did* resolve that no descriptor on that device declares.
     *
     * A binding that resolves to the wrong string is worse than one that
     * resolves to nothing: it is absent from `compared`, absent from `noKnob`,
     * and absent from `unboundKnobs`, so every existing pin stays green while a
     * control goes uncovered. Counted separately for exactly that reason.
     */
    readonly strayBindings: ReadonlyMap<string, readonly string[]>;
    /** Compared parameters per device — a zero here means the device is uncovered. */
    readonly comparedPerDevice: ReadonlyMap<string, number>;
    /**
     * Three-way parameters per device — a zero here means **leg 3 is blind for
     * that whole device** and every one of its rows is silently two-way.
     *
     * Split out from the `threeWay` total for the reason the knob leg was:
     * deleting a device's `ENGINE_SOURCES` entry moved exactly one aggregate
     * number, and since adding a device already forces seven count edits, a low
     * total reads as one more expected change. Per-device it is a named zero.
     */
    readonly threeWayPerDevice: ReadonlyMap<string, number>;
    /** Split source paths declared but absent from disk, per device. */
    readonly missingEngineSources: ReadonlyMap<string, readonly string[]>;
    /** `.rs` files under a split root that no entry claims, per device. */
    readonly undeclaredEngineSources: ReadonlyMap<string, readonly string[]>;
    /** Compared rows that also carry a derived engine clamp — the three-way subset. */
    readonly threeWay: readonly Comparison[];
    /** Every (device, parameter, engine) clamp that disagrees with the declared range. */
    readonly clampDisagree: readonly ClampRow[];
    /**
     * Arm names whose clamp differs between two files on the same device, so no
     * single interval can be claimed. The seventh not-derivable shape.
     */
    readonly contestedClamps: ReadonlyMap<string, readonly string[]>;
};

function buildCensus(): Census {
    const compared: Comparison[] = [];
    const agree: Comparison[] = [];
    const disagree: Comparison[] = [];
    const noKnob = new Map<string, readonly string[]>();
    const ambiguous: string[] = [];
    const notContinuous: string[] = [];
    const unboundKnobs = new Map<string, number>();
    const threeWay: Comparison[] = [];
    const clampDisagree: ClampRow[] = [];
    const strayBindings = new Map<string, readonly string[]>();
    const comparedPerDevice = new Map<string, number>();
    const threeWayPerDevice = new Map<string, number>();
    const contestedClamps = new Map<string, readonly string[]>();
    const missingEngineSources = new Map<string, readonly string[]>();
    const undeclaredEngineSources = new Map<string, readonly string[]>();

    for (const descriptor of BUILTIN_PLUGINS) {
        const binding = PANEL_BINDINGS[descriptor.id];
        if (binding === undefined) {
            continue;
        }
        const panel = readPanelKnobs(descriptor.id);
        const engine = readEngineClamps(descriptor.id);
        unboundKnobs.set(descriptor.id, panel.unbound);
        contestedClamps.set(descriptor.id, [...engine.contested].sort());
        missingEngineSources.set(descriptor.id, [...engine.missingSources].sort());
        undeclaredEngineSources.set(descriptor.id, [...engine.undeclaredSources].sort());
        const declaredIds = new Set(descriptor.parameters.map((param) => param.id));
        strayBindings.set(descriptor.id, [...panel.byParam.keys()].filter((id) => !declaredIds.has(id)).sort());
        const missing: string[] = [];
        let comparedHere = 0;
        let threeWayHere = 0;

        for (const param of descriptor.parameters) {
            if (param.legalSet !== undefined) {
                notContinuous.push(`${descriptor.id}.${param.id}`);
                continue;
            }
            const knobs = panel.byParam.get(param.id);
            if (knobs === undefined) {
                missing.push(param.id);
                continue;
            }
            const spans = new Set(knobs.map((knob) => `${knob.min}..${knob.max}`));
            if (spans.size > 1) {
                ambiguous.push(`${descriptor.id}.${param.id}`);
                continue;
            }
            const knob = knobs[0]!;
            // The engine spells a parameter either exactly as the descriptor
            // does or in the snake_case a worklet translated it to. Trying both
            // and taking whichever the arms answer to is conservative: a name
            // that resolves to neither yields no clamp and lands outside the
            // three-way subset rather than being compared against a guess.
            const armName =
                engine.shared.has(param.id) || hasPerEngineArm(engine, param.id) ? param.id : camelToSnake(param.id);
            const resolved = resolveClamps(engine, armName);
            const uniform = resolved.length === 1 && resolved[0]!.engineId === null ? resolved[0]!.clamp : null;
            const row: Comparison = {
                deviceId: descriptor.id,
                paramId: param.id,
                declared: [param.minValue, param.maxValue],
                travel: [knob.min, knob.max],
                clamp: uniform,
                clampsByEngine: resolved
                    .filter((entry) => entry.engineId !== null)
                    .map((entry) => ({ engineId: entry.engineId!, clamp: entry.clamp })),
                at: knob.at,
            };
            compared.push(row);
            comparedHere++;
            if (resolved.length > 0) {
                threeWay.push(row);
                threeWayHere++;
                for (const entry of resolved) {
                    if (entry.clamp[0] !== param.minValue || entry.clamp[1] !== param.maxValue) {
                        clampDisagree.push({
                            deviceId: descriptor.id,
                            paramId: param.id,
                            engineId: entry.engineId,
                            declared: [param.minValue, param.maxValue],
                            clamp: entry.clamp,
                        });
                    }
                }
            }
            if (knob.min === param.minValue && knob.max === param.maxValue) {
                agree.push(row);
                continue;
            }
            disagree.push(row);
        }
        noKnob.set(descriptor.id, missing.sort());
        comparedPerDevice.set(descriptor.id, comparedHere);
        threeWayPerDevice.set(descriptor.id, threeWayHere);
    }

    return {
        compared,
        agree,
        disagree,
        noKnob,
        ambiguous,
        notContinuous,
        unboundKnobs,
        strayBindings,
        comparedPerDevice,
        threeWayPerDevice,
        missingEngineSources,
        undeclaredEngineSources,
        threeWay,
        clampDisagree,
        contestedClamps,
    };
}

const CENSUS = buildCensus();

// ── Findings ───────────────────────────────────────────────────────────────

type RangeDisagreement = {
    readonly deviceId: string;
    readonly paramId: string;
    readonly declared: readonly [number, number];
    readonly travel: readonly [number, number];
    /**
     * The engine clamp, when leg 3 reaches this parameter. `null` is a claim
     * that has to survive assertion, not a shrug: if a clamp becomes derivable
     * the row reds until someone re-reads the verdict in the light of it.
     */
    readonly clamp: readonly [number, number] | null;
    /** `declared`, `knob`, or `unresolved` — which side this lane judges wrong. */
    readonly wrongSide: 'declared' | 'knob' | 'unresolved';
    readonly reason: string;
};

/**
 * Declared range and knob travel that disagree today.
 *
 * Recorded rather than silently exempted, and asserted **in both directions**:
 * a listed row must still disagree with exactly the numbers written here, and an
 * unlisted disagreement reds immediately. A row that stops being a defect reds
 * until it is deleted, so this table cannot become the place defects go to be
 * forgotten — the same discipline `KNOWN_ENGINE_GAPS` uses in
 * `descriptorEngineParamWeld.spec.ts`.
 *
 * Nothing here is "fixed" by widening the declaration to match the knob. That
 * makes the census green in one line and is the evasion this task most invites:
 * a declaration is only wrong if something independent of the declaration says
 * so, and for two of the three legs that something is the engine.
 */
const KNOWN_RANGE_DISAGREEMENTS: readonly RangeDisagreement[] = [
    {
        deviceId: 'fermenter',
        paramId: 'lfoRate',
        declared: [0, 5000],
        travel: [0, 20],
        clamp: [0, 5000],
        wrongSide: 'knob',
        reason:
            'The **mirror** of #1474, not a repeat of it. #1474 found three ranges declared *narrower* than the knob, ' +
            'where a clamp against the declaration would truncate the sweep. This one is declared 250× *wider*: the ' +
            'LFO Rate knob travels 0..20 Hz (`Fermenter/presentations/components/LfoSection.tsx`) while ' +
            '`FERMENTER_DESCRIPTOR` declares 0..5000 (`FermenterDescriptor.ts`, `lfoRate`). Nothing truncates — the ' +
            'defect points the other way. An automation lane drawn on LFO Rate offers a curve up to 5000, the lane ' +
            'picker scales its editor to that span, and 99.6% of the drawable range is travel the panel never ' +
            'offers.\n\n' +
            '**The knob is the wrong side. What settles it is where the LFO is ticked, not the clamp.**\n' +
            '`crates/daw-dsp/src/fermenter/voice.rs:567` — `let lfo_val = self.lfo.tick(p.lfo_rate, ' +
            'p.sample_rate);` — sits **inside the per-sample inner loop** opened at `:560` (`for i in ' +
            '0..block_size`). The LFO is evaluated once per sample, not once per block, so 5000 Hz is functionally ' +
            'reachable modulation rather than a number the DSP would alias away. A control-rate LFO ticked per block ' +
            'could not honour 5000 Hz at all, and that would have made 20 the right ceiling.\n\n' +
            'The clamp (`layer.rs:631`, `"lfo_rate" => self.lfo_rate.set(value.clamp(0.0, 5000.0))`) agrees, and this ' +
            "census derives it — the row's `clamp` above is read, not typed — but it is **weaker evidence than the " +
            'tick and should not be leaned on alone**: a hand-written bound in Rust is exactly as copyable between ' +
            'parameters as a number in a descriptor, so it cannot by itself refute a copy theory.\n\n' +
            '**The strongest counter-argument, stated and answered.** Fermenter has a *separate, dedicated* ' +
            'audio-rate modulator: `audio_mod_rate`, clamped to the identical 0..5000 (`layer.rs:727`) and ' +
            'documented `// 0-5000 Hz` (`voice.rs:43`). If the synth already has a purpose-built audio-rate path, ' +
            'the natural reading is that `lfoRate` copied its ceiling by accident and the LFO was only ever meant to ' +
            'be a 0..20 Hz modulator — which would make the *declaration* wrong, not the knob. That argument loses ' +
            'on the tick: a parameter copied by accident would not also have been wired through a per-sample ' +
            'evaluation. `audio_mod_rate` targets the oscillator directly (ring/FM-style), while `lfo_rate` runs ' +
            'through the mod matrix (`voice.rs:570-575`) — two audio-rate sources with different destinations is a ' +
            'design, not a duplication.\n\n' +
            'An earlier revision marked this row `unresolved` and asserted that `lfo_rate` "is not statically ' +
            'resolvable to a clamp". That was simply false — the census was already deriving the clamp while the ' +
            'prose beside it denied the clamp existed.\n\n' +
            'Two legs against one, so the knob is the under-provisioned side. **Not fixed here.** Widening a shipped ' +
            "control's travel 250× changes its feel across its whole useful range, and a 0..5000 Hz LFO wants a log " +
            'taper rather than the linear one it has — that is a control-design change, not a number change, and it ' +
            'belongs to whoever owns the synth. Recorded with the evidence that identifies the side.',
    },
];

/**
 * Leg 3 — the engine clamp — and precisely where its derivation stops.
 *
 * Written here, at the point the derivation stops, rather than only in a PR
 * description: a future lane reading this file will otherwise assume the third
 * leg is covered everywhere and build on it. It is **not** a population-wide
 * equality. It covers 116 of the 190 compared parameters — the ones whose arm
 * contains a two-sided numeric `value.clamp(a, b)` (bounds literal or resolved
 * through an imported const) or whose explicitly mapped
 * one-hop provider does. The remaining 74 are not
 * skipped for effort; each shape below yields no interval to compare, and
 * inventing one is exactly the "fabricate a clamp from a comment" this census
 * must not do.
 *
 *  1. **No clamp at all.** `self.x = value` / `x.set(value)` — 52 arms across
 *     the scanned crates. Crumbs' `master_gain.set(value)`
 *     (`crates/daw-dsp/src/crumbs/engine.rs:717`) is #1474's own example, and it
 *     is why the descriptor was the only thing that could have truncated that
 *     knob. "Unbounded" is not a range that can be equal or unequal to 0..2.
 *  2. **One-sided.** `value.max(0.0)` — 21 arms, including Crumbs `decay`
 *     (`crumbs/engine.rs:729`) and `release` (`:739`), plus `attack` (`:719`) and
 *     `hold` (`:724`), which #1474 did not name but are the same shape. A floor
 *     with no ceiling gives one endpoint; the other would have to be invented.
 *  3. **Clamp on a *transformed* value.** `(value / 10.0).clamp(0.0, 1.0)`
 *     (`grinder/pedals.rs:36-38`), `(value * 0.01).clamp(0.0, 1.0)`
 *     (`crust/engine.rs:389`). The bound describes the post-transform value, so
 *     reading `0..1` off it would assert a wire domain of 0..1 for a control
 *     whose wire domain is 0..10 or 0..100 — a false disagreement on every row.
 *     The scanner's regex requires `value` or `(value as T)` immediately before
 *     `.clamp`, which excludes these by construction.
 *  4. **Clamp one or more hops away.** ~118 arms are pure pass-throughs to a
 *     sub-processor's own `set_param` (`toaster/engines/mod.rs:409-435`,
 *     `proof-chamber/src/lib.rs:281-297`), and ~27 hand the raw value to a setter
 *     that may or may not clamp inside (`bacteria/engine.rs:815-824`).
 *  5. **Const bounds without one literal author.** The shared-constants
 *     campaign moved bounds into imported consts, and
 *     `readRustConstReferences` follows the file's `use` to the defining
 *     module's literal (`THRESHOLD_MIN_DB` → −60.0), the way the knob leg
 *     follows `min={GAIN_TRIM_DB.min}`. What stays refused is every other
 *     const shape: a computed or re-exported value, a tuple member
 *     (`WIDTH_RANGE.0`), a helper's own parameters (`clamped_param`'s
 *     `min`/`max`), and a name that arrives through no `use` path —
 *     `MAX_BANDS`, `MAX_BURSTS` and `MAX_VOICES` are each defined more than
 *     once with different values in different modules (`crust/bands.rs:19` = 5
 *     against `bacteria/engine.rs:22` = 6), so a bare name still picks the
 *     wrong one.
 *  6. **Two files in one source group clamping the same name differently.**
 *     A name can then carry two intervals with nothing to attribute them to.
 *     `contested` collects these and refuses the name rather than picking a
 *     file.
 *
 *     **This entry used to be much larger, and most of it was this census's own
 *     mistake.** Clamps were unioned per *device*, so a name clamped differently
 *     by two exclusive alternatives looked identical to a genuinely ambiguous
 *     one. `gluten` (`ratio`, `attack`) and `dutch-oven` (`decay`, `damping`)
 *     were filed here — and they are not ambiguous at all: each interval belongs
 *     to a named topology or algorithm, selected by a parameter the *descriptor
 *     itself declares*. Filing them as unreadable traded eight recordable
 *     findings for silence, and the silence covered the largest dead zone in the
 *     census (`gluten.ratio` on Diode: 14 of 19 units of travel). Clamps are now
 *     keyed by (source group, name) — see `ENGINE_SPLITS` — and both devices are
 *     empty here.
 *
 *     What remains is the real thing: `bacteria.spectralBlur`, clamped 0..1 in
 *     `spectral.rs:35` and 0..0.999 in `stft.rs:219` — two stages of one signal
 *     path, both live at once, with no selector to attribute them to — and seven
 *     Toaster arms spread across its twenty-nine pad engines, none of which is a
 *     declared parameter.
 *  7. **Crumbs' enum dispatch, specifically.** The public `set_param`
 *     (`crumbs/mod.rs:95-101`) clamps nothing: it maps the name to a
 *     `CrumbsParam` through `parse_crumbs_param` (`crumbs/types.rs:321`) and
 *     dispatches into `crumbs/engine.rs:715`, where the arms are enum variants
 *     rather than string literals. **This scanner therefore reads zero clamps
 *     for Crumbs** — the device #1474's three defects were found on. Its knob
 *     leg is fully covered (13 of 13 parameters compared, `noKnob` 0), so the
 *     defect class is caught there; but a Crumbs-only clamp defect is invisible
 *     to this file, and closing that needs a name→variant→clamp join that this
 *     lane did not build.
 *
 * `notDerivable` is asserted rather than merely described, so that a later lane
 * that closes one of these shapes has to come here and delete the row.
 */
const ENGINE_CLAMP_COVERAGE = {
    derivable:
        'two-sided numeric `value.clamp(a, b)` in the `set_param` arm body, or an explicitly mapped one-hop setter that receives raw `value`',
    notDerivable: [
        'bare assignment (`self.x = value`, `x.set(value)`) — no interval exists',
        'one-sided (`value.max(0.0)`, `.min(n)`) — one endpoint only, the other would have to be invented',
        'clamp on a transformed value (`(value / 10.0).clamp(…)`) — bounds the result, not the wire domain',
        'unmapped clamp applied in a callee or in a sub-processor the arm delegates to',
        'const bounds with no one literal author — computed, re-exported, or a name differing modules define without a `use` saying which',
        'contested — two files in one source group clamp the same arm name to different intervals',
        'Crumbs: enum-variant arms behind `parse_crumbs_param`, not string arms',
    ],
} as const;

type ClampDisagreement = {
    readonly deviceId: string;
    readonly paramId: string;
    /**
     * The alternative this clamp belongs to, or `null` when the bound is shared
     * across every alternative.
     *
     * A non-null engine id makes the row's cost *conditional on a user setting*,
     * which is why it has to be part of the row rather than flattened away: the
     * `gluten` rows below are inert travel **only while that topology is
     * selected**, and a fix that ignores the condition breaks the others.
     */
    readonly engineId: string | null;
    readonly declared: readonly [number, number];
    readonly clamp: readonly [number, number];
    /**
     * `engine-narrower` — the descriptor and knob offer travel the DSP silently
     * discards; the user turns the knob through a dead zone. This is the mirror
     * of #1474 and the one that costs something.
     *
     * `engine-wider` — the engine tolerates more than the UI offers. Nothing is
     * truncated and nothing is dead; the product simply exposes less than the
     * DSP can do. Recorded for completeness, not as a defect.
     */
    readonly direction: 'engine-narrower' | 'engine-wider';
    readonly reason: string;
};

/**
 * Declared range and engine clamp that disagree, for the 117 parameters where
 * the clamp is derivable.
 *
 * Every row's verdict is a **claim with its evidence**, not a settled fact — the
 * point of writing them next to the data rather than in a merged PR body is that
 * the next person to touch one of these numbers can check the reasoning.
 *
 * Nothing here is fixed by editing the declaration to match, and for a reason
 * that is specific rather than procedural: in five of the seven rows the
 * *declaration and the knob already agree with each other*, so the declaration
 * is the side with two votes. Changing it to match the engine would move the
 * knob's travel out of agreement and trade one disagreement for another.
 * Asserted in both directions — a row that stops disagreeing reds until deleted.
 */
const KNOWN_CLAMP_DISAGREEMENTS: readonly ClampDisagreement[] = [
    {
        deviceId: 'fermenter',
        paramId: 'samplerStart',
        engineId: null,
        declared: [0, 1],
        clamp: [0, 0.99],
        direction: 'engine-narrower',
        reason:
            '`"sampler_start" => self.sampler_start = value.clamp(0.0, 0.99)` ' +
            '(`crates/daw-dsp/src/fermenter/layer.rs:722`). **The engine is right and the disagreement is cosmetic.** ' +
            'A start point of exactly 1.0 is the end of the sample, i.e. nothing to play; the 0.99 ceiling is a ' +
            'degenerate-case guard, and its partner `samplerEnd` carries the mirror floor. The dead zone is the top 1% ' +
            'of a knob whose useful travel is the other 99%. Recorded rather than fixed because narrowing the declared ' +
            'range to 0.99 would retroactively clamp automation curves in saved projects for no audible gain — a ' +
            'data-affecting change that does not belong in a census.',
    },
    {
        deviceId: 'fermenter',
        paramId: 'samplerEnd',
        engineId: null,
        declared: [0, 1],
        clamp: [0.01, 1],
        direction: 'engine-narrower',
        reason:
            '`"sampler_end" => self.sampler_end = value.clamp(0.01, 1.0)` (`fermenter/layer.rs:723`). Mirror of ' +
            '`samplerStart` and the same verdict: the engine floor is a degenerate-case guard, the dead zone is the ' +
            'bottom 1%, and the fix is not worth clamping saved automation for.',
    },
    {
        deviceId: 'bacteria',
        paramId: 'chorusFeedback',
        engineId: null,
        declared: [-1, 1],
        clamp: [-0.95, 0.95],
        direction: 'engine-narrower',
        reason:
            '`"chorusFeedback" => self.feedback = value.clamp(-0.95, 0.95)` ' +
            '(`crates/daw-dsp/src/bacteria/chorus.rs:93`). **The engine is right and this one is not cosmetic — it is ' +
            'the mirror of #1474 with real user-visible cost.** A delay-line feedback coefficient at |1.0| does not ' +
            'decay: the loop sustains or grows without bound, so 0.95 is a stability limit rather than a taste ' +
            'choice, and it cannot move. What is wrong is the pair that agree with each other: the descriptor declares ' +
            '±1 and the knob travels ±1 (`Bacteria/presentations/views/BacteriaPanel.tsx:1074`), so the top 5% of ' +
            'travel at each end is a dead zone — the user pushes feedback to 100%, the readout says 100%, and the ' +
            'sound stops changing at 95%.\n\n' +
            '**Confidence and what I did not do.** I am confident the engine is correct (unconditional for a feedback ' +
            'coefficient) and confident the current state is a defect (five per cent of a knob does nothing). I am ' +
            'NOT confident which of the other two to move, and did not guess: narrowing the declaration to ±0.95 ' +
            "clamps saved automation, and narrowing the knob changes a shipped control's feel. Both are product " +
            'decisions. This is the second row I would like a second pair of eyes on.',
    },
    {
        deviceId: 'bacteria',
        paramId: 'phaserFeedback',
        engineId: null,
        declared: [-1, 1],
        clamp: [-0.95, 0.95],
        direction: 'engine-narrower',
        reason:
            '`"phaserFeedback" => self.feedback = value.clamp(-0.95, 0.95)` (`bacteria/chorus.rs:220`). Same defect, ' +
            'same engine reasoning, same unresolved question as `chorusFeedback` — an all-pass feedback path is as ' +
            'unstable at |1.0| as a delay one. Listed separately rather than folded in because the two are separate ' +
            'declarations and either could be fixed without the other.',
    },
    {
        deviceId: 'fermenter',
        paramId: 'fmModAmount',
        engineId: null,
        declared: [0, 4],
        clamp: [0, 10],
        direction: 'engine-wider',
        reason:
            '`"fm_mod_amount" => self.fm_mod_amount = value.clamp(0.0, 10.0)` (`fermenter/layer.rs:676`). No defect ' +
            'and nothing dead: the descriptor and the knob agree on 0..4 and everything in that span reaches the DSP ' +
            'intact. The engine merely tolerates more index than the UI offers. Recorded so the direction is on the ' +
            'record — if someone later widens the knob to 10 expecting the engine to be the limit, this row already ' +
            'says it is not.',
    },
    {
        deviceId: 'bacteria',
        paramId: 'grainSize',
        engineId: null,
        declared: [10, 500],
        clamp: [1, 500],
        direction: 'engine-wider',
        reason:
            '`"grainSize" => self.grain_size_ms = value.clamp(1.0, 500.0)` ' +
            '(`crates/daw-dsp/src/bacteria/granular.rs:99`). Engine floor 1 ms against a UI floor of 10 ms. Not a ' +
            'defect — the UI declines to offer the bottom 9 ms, which at 1 ms grains is closer to a buzz than a ' +
            'texture. Nothing is truncated and nothing is inert.',
    },
    {
        deviceId: 'bacteria',
        paramId: 'grainDensity',
        engineId: null,
        declared: [1, 100],
        clamp: [0.1, 100],
        direction: 'engine-wider',
        reason:
            '`"grainDensity" => self.density = value.clamp(0.1, 100.0)` (`bacteria/granular.rs:100`). Engine floor ' +
            '0.1 grains/s against a UI floor of 1. Same reading as `grainSize`: the UI offers a subset of what the ' +
            'DSP accepts, which truncates nothing.',
    },
    {
        deviceId: 'gluten',
        paramId: 'ratio',
        engineId: 'diode',
        declared: [1, 20],
        clamp: [1.5, 6],
        direction: 'engine-narrower',
        reason:
            '**The largest dead zone in this census, and the first revision hid it.** ' +
            '`"ratio" => self.ratio = value.clamp(1.5, 6.0), // 33609 has limited ratio range` ' +
            '(`crates/daw-dsp/src/gluten/diode.rs:92`), against VCA and FET which both clamp 1.0..20.0 ' +
            '(`vca.rs:152`, `fet.rs:92`) and Opto which has no `ratio` arm at all.\n\n' +
            '`gluten/engine.rs:320-332` forwards every non-global name to all four topologies, but `:456` processes ' +
            'through `active_topology` alone — so only the selected topology is audible. **With Diode selected the ' +
            'Ratio knob is inert from 6:1 to 20:1**: 14 of its 19 units of travel do nothing while the readout keeps ' +
            'printing up to `20:1`. Reachable by hand, not only by automation.\n\n' +
            '**The engine is right.** The comment in the Rust is the justification: the Neve 33609 this topology ' +
            'models has a limited ratio range, and a diode-bridge compressor that offered 20:1 would not be modelling ' +
            'it. The 1.5 floor is the same fact from the other end.\n\n' +
            '**The production fix is a topology-aware knob range or readout — NOT a descriptor narrowing.** Narrowing ' +
            '`ratio` to 1..6 globally would silently break VCA and FET, which legitimately use the full span, and ' +
            'would clamp saved automation on every project using them. The declaration is correct *for three of the ' +
            'four topologies*; what is missing is that the control does not know which one is live. Recorded rather ' +
            'than fixed because making a knob range depend on another parameter is a panel-behaviour change with its ' +
            'own automation questions (what happens to a drawn curve when the topology switches?), and that is a ' +
            'product decision.',
    },
    {
        deviceId: 'gluten',
        paramId: 'attack',
        engineId: 'fet',
        declared: [0.02, 250],
        clamp: [0.02, 2],
        direction: 'engine-narrower',
        reason:
            '`"attack" => self.attack_ms = value.clamp(0.02, 2.0)` (`crates/daw-dsp/src/gluten/fet.rs:93-96`), ' +
            'against VCA at 0.02..250 (`vca.rs:153-156`). **With FET selected the Attack knob is inert above 2 ms** — ' +
            'over half of a 4.1-decade log taper, readout still printing up to `250 ms`.\n\n' +
            'Worse reach than the Diode row: **FET is what the shipped "Punch" style selects** ' +
            '(`GlutenPanel.tsx:119-122`), so this is not an exotic configuration a user has to go looking for. ' +
            "The engine is again right — an 1176-style FET compressor's attack is specified in microseconds to a " +
            'couple of milliseconds, and 250 ms would not be that circuit.\n\n' +
            'Same fix and same warning as `ratio`: **topology-aware range or readout, not a descriptor narrowing.** ' +
            "Clamping the declaration to 0.02..2 would destroy VCA's entire useful attack range.",
    },
    {
        deviceId: 'gluten',
        paramId: 'attack',
        engineId: 'diode',
        declared: [0.02, 250],
        clamp: [0.5, 30],
        direction: 'engine-narrower',
        reason:
            '`"attack" => self.attack_ms = value.clamp(0.5, 30.0)` (`gluten/diode.rs:93-96`). Dead at **both** ends: ' +
            'below 0.5 ms and above 30 ms. Listed as its own row rather than folded into the FET one because the ' +
            'interval is different and either could be fixed without the other — the same reason ' +
            '`chorusFeedback` and `phaserFeedback` are two rows.',
    },

    // ── Dutch Oven, surfaced by the same split ────────────────────────────
    //
    // Five rows the union hid under `contested: ['damping', 'decay']`. Both
    // names are declared 0..0.999 and both knobs travel 0..0.999
    // (`ProofChamberPanel.tsx:557`, `:617`), so the declaration and the knob
    // agree and only the per-algorithm clamp differs.
    {
        deviceId: 'dutch-oven',
        paramId: 'decay',
        engineId: 'spring',
        declared: [0, 0.999],
        clamp: [0, 0.95],
        direction: 'engine-narrower',
        reason:
            '`"decay" | "feedback" => { self.feedback = value.clamp(0.0, 0.95); }` ' +
            '(`crates/proof-chamber/src/spring.rs:123-125`). **The substantive one of the five.** With the Spring ' +
            'algorithm selected the Decay knob is inert over its top 4.9% — the same order as the ' +
            '`bacteria.chorusFeedback` dead zone, and for the same physical reason: this is a recirculating ' +
            'feedback coefficient, so the engine bound is a stability limit, not a taste choice. The engine is ' +
            'right.\n\n' +
            'Same fix and same warning as the Gluten rows: **algorithm-aware knob range or readout, not a descriptor ' +
            'narrowing.** Plate accepts 0.9999 and would lose its longest tails if `decay` were clamped to 0.95 ' +
            'globally.',
    },
    {
        deviceId: 'dutch-oven',
        paramId: 'decay',
        engineId: 'reverse',
        declared: [0, 0.999],
        clamp: [0, 0.99],
        direction: 'engine-narrower',
        reason:
            '`"decay" => self.decay = value.clamp(0.0, 0.99)` (`crates/proof-chamber/src/reverse.rs:70`). Dead over ' +
            'the top 0.9% of travel. Recorded for completeness and judged **marginal**: 0.99 against a declared ' +
            '0.999 is a rounding-scale difference on a coefficient whose audible effect is already asymptotic near ' +
            'the top. Not worth a control change on its own; worth knowing when the Spring row above is fixed, ' +
            'because a per-algorithm range would naturally cover it.',
    },
    {
        deviceId: 'dutch-oven',
        paramId: 'damping',
        engineId: 'spring',
        declared: [0, 0.999],
        clamp: [0, 0.99],
        direction: 'engine-narrower',
        reason:
            '`"damping" => self.damping = value.clamp(0.0, 0.99)` (`crates/proof-chamber/src/spring.rs:126`). Same ' +
            'marginal 0.9% as the reverse `decay` row, same reading.',
    },
    {
        deviceId: 'dutch-oven',
        paramId: 'decay',
        engineId: 'plate',
        declared: [0, 0.999],
        clamp: [0, 0.9999],
        direction: 'engine-wider',
        reason:
            '`"decay" => self.decay = value.clamp(0.0, 0.9999)` (`crates/proof-chamber/src/proof_chamber.rs:470`). ' +
            'Not a defect: the plate accepts one extra nine that the declaration and the knob decline to offer. ' +
            'Nothing is truncated and nothing is inert. Recorded so the direction is on the record — this is the ' +
            'row that makes it concrete that a global narrowing to fix Spring would be narrowing away real Plate ' +
            'capability.',
    },
    {
        deviceId: 'dutch-oven',
        paramId: 'damping',
        engineId: 'plate',
        declared: [0, 0.999],
        clamp: [0, 0.9999],
        direction: 'engine-wider',
        reason: '`"damping" => self.damping = value.clamp(0.0, 0.9999)` (`proof_chamber.rs:471`). As above.',
    },
    {
        deviceId: 'crust',
        paramId: 'gain',
        engineId: null,
        declared: [0, 18],
        clamp: [0, 24],
        direction: 'engine-wider',
        reason:
            '`self.input_gain_db = value.clamp(0.0, 24.0)` (`crates/daw-dsp/src/crust/engine/crust_engine.rs`). ' +
            'Not a defect: the engine accepts 6 dB more push than the fader offers. Every position of the fader ' +
            'reaches the engine unchanged, so no travel is inert.',
    },
    {
        deviceId: 'crust',
        paramId: 'ceiling',
        engineId: null,
        declared: [-6, 0],
        clamp: [-24, 0],
        direction: 'engine-wider',
        reason:
            '`self.ceiling_db = value.clamp(-24.0, 0.0)` (`crust/engine/crust_engine.rs`). Not a defect: the engine ' +
            'accepts a lower ceiling than the fader offers. Every position of the fader reaches the engine ' +
            'unchanged, so no travel is inert.',
    },
];

describe('declared parameter range agrees with the knob that drives it', () => {
    it('reads real knob travel out of the panels it claims to read', () => {
        // An absence assertion needs a presence pin (ADR 0015 rule 4). If
        // `readTag` regressed, or the binding attributes stopped matching, every
        // device would report zero bound knobs and the equality assertion below
        // would pass vacuously on an empty population. Pin travel from four
        // panels that use four *different* binding attributes, including the
        // exact parameter #1474 fixed.
        const crumbs = readPanelKnobs('builtin-crumbs').byParam;
        expect(crumbs.get('masterGain')?.[0]?.min).toBe(0);
        expect(crumbs.get('masterGain')?.[0]?.max).toBe(2); // onChange binding
        expect(crumbs.get('release')?.[0]?.max).toBe(10);

        const gluten = readPanelKnobs('gluten').byParam;
        expect(gluten.get('threshold')?.[0]?.min).toBe(-60); // param= binding
        expect(gluten.get('ratio')?.[0]?.max).toBe(20);

        const bacteria = readPanelKnobs('bacteria').byParam;
        expect(bacteria.get('mix')?.[0]?.max).toBe(1); // paramId= binding
        expect(bacteria.get('drive')?.[0]?.max).toBe(100); // typed knob table
        expect(bacteria.get('filterCutoff')?.[0]?.max).toBe(20_000); // imported bound in that table

        const chamber = readPanelKnobs('dutch-oven').byParam;
        // Reached only through the PARAM_MAP translation: the panel spells this
        // `shimmerAmount`, the descriptor spells it `shimmer_amount`.
        expect(chamber.get('shimmer_amount')?.[0]?.max).toBe(1);
        expect(chamber.get('early_late')?.[0]?.max).toBe(1);
    });

    it('compares a population derived from the descriptors, not a hand-kept list', () => {
        // Hand-maintained device lists have been wrong four times in this
        // campaign, so the set of devices with a bespoke panel is *derived* from
        // `hasCustomUI` and the binding table is required to cover it exactly. A
        // device that gains a custom panel without an entry here reds; an entry
        // for a device that loses its panel reds too.
        const withCustomUi = BUILTIN_PLUGINS.filter((descriptor) => descriptor.hasCustomUI === true)
            .map((descriptor) => descriptor.id)
            .sort();
        expect(Object.keys(PANEL_BINDINGS).sort()).toStrictEqual(withCustomUi);
    });

    it('excludes generic-UI devices, whose slider bounds are the declaration itself', () => {
        // The tautology guard, asserted rather than described. A device with no
        // bespoke panel renders through `DeviceParameterControl`, which sets
        // `min`/`max` from `param.minValue`/`param.maxValue` — comparing those
        // would compare the declaration with itself. Prove the exclusion is real
        // by naming devices that are in `BUILTIN_PLUGINS` and out of the
        // compared population.
        const comparedDevices = new Set(CENSUS.compared.map((row) => row.deviceId));
        expect(comparedDevices.has('builtin-synth')).toBe(false);
        expect(comparedDevices.has('builtin-eq')).toBe(false);
        expect(comparedDevices.has('faust-1176-compressor')).toBe(false);
        expect(BUILTIN_PLUGINS.some((descriptor) => descriptor.id === 'builtin-synth')).toBe(true);
    });

    it('the Decay EQ point’s own travel matches the range the descriptor declares', () => {
        // Leg 2 by hand, for the six parameters the generic scanner cannot
        // reach. `DecayEqPoint` serves all six bands from one slider whose
        // writes name no parameter, and it clamps a drag against the same two
        // constants as the slider's `min`/`max`, so those constants are the
        // control's real travel. Without this the six sit in `noKnob` and the
        // census says nothing about them — which is exactly the silent coverage
        // hole the per-device pin above exists to make visible.
        //
        // Read out of the source for the same reason the Rust arms are.
        const point = readFileSync(
            join(REPO_ROOT, 'src/modules/ProofChamber/presentations/components/DecayEqPoint.tsx'),
            'utf8'
        );
        const travel = (name: string): number => {
            const hit = new RegExp(String.raw`const ${name} = (${NUMBER});`).exec(point);
            expect(hit, `${name} is no longer a numeric literal in DecayEqPoint.tsx`).not.toBeNull();
            return Number(hit![1]);
        };

        const chamber = BUILTIN_PLUGINS.find((descriptor) => descriptor.id === 'dutch-oven')!;
        const bands = chamber.parameters.filter((param) => param.id.startsWith('decay_eq_'));
        // Presence pin: an empty band list would make the comparison vacuous.
        expect(bands.map((param) => param.id)).toStrictEqual([
            'decay_eq_0',
            'decay_eq_1',
            'decay_eq_2',
            'decay_eq_3',
            'decay_eq_4',
            'decay_eq_5',
        ]);

        for (const param of bands) {
            expect([param.minValue, param.maxValue], `${param.id} declared range against the point`).toStrictEqual([
                travel('MIN_MULT'),
                travel('MAX_MULT'),
            ]);
        }
    });

    it('every declared range that has a knob equals that knob’s travel', () => {
        const unexpected = CENSUS.disagree.filter(
            (row) =>
                !KNOWN_RANGE_DISAGREEMENTS.some(
                    (known) => known.deviceId === row.deviceId && known.paramId === row.paramId
                )
        );
        expect(
            unexpected.map(
                (row) =>
                    `${row.deviceId}.${row.paramId} declared[${row.declared.join('..')}] knob[${row.travel.join('..')}] ${row.at}`
            )
        ).toStrictEqual([]);
    });

    it('every recorded disagreement is still a disagreement, with the numbers recorded', () => {
        // The other direction. A row that stops disagreeing — because someone
        // fixed the declaration or the knob — must red until the row is deleted,
        // so the table cannot outlive the defect it documents.
        for (const known of KNOWN_RANGE_DISAGREEMENTS) {
            const row = CENSUS.disagree.find(
                (candidate) => candidate.deviceId === known.deviceId && candidate.paramId === known.paramId
            );
            expect(row, `${known.deviceId}.${known.paramId} no longer disagrees — delete the row`).toBeDefined();
            expect(row!.declared).toStrictEqual(known.declared);
            expect(row!.travel).toStrictEqual(known.travel);
            // The engine clamp is part of the recorded evidence, so it is
            // asserted like the rest of it. This is the assertion the first
            // revision of the `lfoRate` row needed and did not have: its prose
            // said leg 3 could not reach `lfo_rate` while the census beside it
            // was already deriving 0..5000. A verdict that misdescribes its own
            // evidence now reds.
            expect(row!.clamp).toStrictEqual(known.clamp);
        }
    });

    it('records how much of the population each leg actually covers', () => {
        // Count provenance. These are pinned so the census cannot silently
        // shrink: a refactor that renames a binding attribute, or moves a panel
        // out of `presentations/`, drops parameters out of `compared` into
        // `noKnob` without changing any assertion above. Pinning the split turns
        // that into a red.
        //
        // compared = descriptor parameters on a bespoke-panel device that the
        // scanner bound to exactly one knob with two numeric bounds. Two fewer
        // since #2076: the XY morph position is UI-resolved and no longer a
        // descriptor parameter with a knob. Retiring inert breakdown depth removes one more.
        // Fermenter's Modulation tab adds four knobs: chaos amount and speed, drift and glide time.
        // Its Karplus controls add two: brightness and damping. Its Layers tab names two that were
        // already there: level and pan. Its Effects tab adds one: voice drive.
        // Dutch Oven's vintage mode and shimmer pitch are keys rather than knobs, which removes two.
        // Crust's two Link controls are knobs that name their parameters, adding two. Its push and
        // ceiling faders name theirs too, adding two more.
        expect(CENSUS.compared.length).toBe(201);
        expect(CENSUS.agree.length).toBe(200);
        expect(CENSUS.disagree.length).toBe(1);
        expect(CENSUS.ambiguous).toStrictEqual([]);

        // threeWay = the subset of `compared` that ALSO has a derivable engine
        // clamp. 125 of 201 is the honest size of the three-way census; the
        // other 76 are two-way only, for the shapes named in
        // `ENGINE_CLAMP_COVERAGE.notDerivable`. Distribution is pinned
        // separately, by identity, in `threeWayPerDevice`.
        //
        // Following imported const references also resolves same-file
        // literal consts, which made bacteria's `sampleRateReduce` derivable
        // (`(value as u32).clamp(1, MAX_SR_DIVIDER)`, `MAX_SR_DIVIDER = 64`
        // authored in both `distortion.rs` and `lofi.rs`). The Gluten
        // second-stage amount is no longer a knob, removing one row.
        expect(CENSUS.threeWay.length).toBe(125);

        // The findings themselves, **by identity**. This was a bare count, which
        // is the wrong shape for a list of named defects: one row leaving while
        // another arrives is invisible to a count and is exactly the swap the
        // per-device pins exist to catch. Keyed by engine, because a row is
        // per (device, parameter, alternative).
        expect(
            CENSUS.clampDisagree.map((row) => `${row.deviceId}.${row.paramId}@${row.engineId ?? 'shared'}`)
        ).toStrictEqual([
            'dutch-oven.decay@plate',
            'dutch-oven.decay@spring',
            'dutch-oven.decay@reverse',
            'dutch-oven.damping@plate',
            'dutch-oven.damping@spring',
            'fermenter.samplerStart@shared',
            'fermenter.samplerEnd@shared',
            'fermenter.fmModAmount@shared',
            'gluten.ratio@diode',
            'gluten.attack@fet',
            'gluten.attack@diode',
            'bacteria.chorusFeedback@shared',
            'bacteria.phaserFeedback@shared',
            'bacteria.grainSize@shared',
            'bacteria.grainDensity@shared',
            'crust.gain@shared',
            'crust.ceiling@shared',
        ]);

        // `legalSet` selectors: oversampling factors and the like. A set of legal
        // values has no "travel" — the control steps between members rather than
        // sweeping — so the three-way comparison does not apply and forcing it
        // would report every one of them as a disagreement. Named rather than
        // counted: with `noKnob` and `ambiguous` already identity-pinned, this
        // was the last route by which a parameter could leave `compared` without
        // any assertion naming it.
        expect(CENSUS.notContinuous).toStrictEqual([
            'dutch-oven.algorithm',
            'gluten.oversampling',
            'crust.oversampling',
        ]);
    });

    it('pins compared coverage per device, so a device at zero is stated not implied', () => {
        // **The most important assertion in this file**, and the one it shipped
        // without. A total of 199 says nothing about distribution: the first
        // revision reported "184 across 13 devices" while six of the thirteen
        // were at zero, and #1474's exact defect could be re-created on
        // `masterGain` in Toaster, Levain and GrandBoule simultaneously — three
        // shipped `max={2}` knobs — with the spec still green. A census whose
        // coverage can silently shrink is the failure mode this file exists to
        // prevent, applied to itself.
        expect(Object.fromEntries(CENSUS.comparedPerDevice)).toStrictEqual({
            'builtin-crumbs': 13,
            'dutch-oven': 15,
            fermenter: 66,
            gluten: 23,
            // Two fewer since #2076: the XY morph position is UI-resolved and
            // no longer a descriptor parameter with a knob.
            bacteria: 39,
            grinder: 25,
            crust: 10,
            // Reached only because `readBoundParamId` takes the id from any
            // argument position: `setToasterKitParam(deviceId, 'swing', value)`.
            toaster: 4,
            // `setLevainParamWithAudio(deviceId, 'masterGain', value)`, same reason.
            levain: 1,
            // The patch switch translates gains and Lookahead. The ceiling
            // gesture supplies its descriptor id separately.
            proof: 4,

            // ── The zeros. Each is a real gap with a real cause. ──────────────
            //
            // The Tuner has no knobs: `a4_hz` is a numeric field, `mute` and
            // `tone` are toggles. Nothing to compare, and no defect implied.
            'native-scoring': 0,
            // Yeast declares no device parameters at all (#4650 removed the
            // four `arp_*` ids no runtime read), so there is nothing to
            // compare; its panel renders 48 per-processor rack controls — see
            // `unboundKnobs`.
            yeast: 0,
            // The lid knob's action states its descriptor id explicitly
            // (`panel.actions.setLidPosition` → `paramId: 'lidPosition'`).
            // Grand Boule's other controls still name their parameter only in
            // their action/function names, so they remain named below rather
            // than being guessed by the scanner.
            'grand-boule': 1,
        });
    });

    it('pins three-way coverage per device, so leg 3 cannot go dark on one device', () => {
        // Same remedy as `comparedPerDevice`, applied to the leg that still had
        // the hole. Deleting a device's `ENGINE_SOURCES` entry — the shape of
        // adding a device and forgetting it, since a missing key was handled
        // exactly like Yeast's deliberate `null` — moved **one** aggregate
        // number and nothing else. Adding a device already forces seven count
        // edits, so a low total reads as one more expected change. Per device it
        // is a named zero that has to be justified.
        expect(Object.fromEntries(CENSUS.threeWayPerDevice)).toStrictEqual({
            fermenter: 60,
            gluten: 20,
            // One higher than before const references resolved:
            // `sampleRateReduce` clamps to a file-local literal const
            // (`MAX_SR_DIVIDER = 64`, authored identically in
            // `distortion.rs` and `lofi.rs`), which the literal-only reader
            // could not see.
            bacteria: 21,
            'dutch-oven': 12,
            // Only four of Grinder's 25 compared parameters reach leg 3: most of
            // its arms are the transformed-value shape `(value / 10.0).clamp(…)`
            // (`grinder/pedals.rs:36-38`), deliberately unreadable.
            grinder: 4,
            toaster: 3,
            crust: 4,
            levain: 1,
            // `lim_ceiling` calls `clamped_param(value, MIN_CEILING_DB,
            // MAX_CEILING_DB, …)`, a helper/named-constant shape this scanner
            // does not derive. The other compared rows, `input_gain` and
            // `output_gain`, delegate to `gain_from_db(value)`, putting their
            // clamps another call away.
            proof: 0,

            // ── Leg 3 is blind for these four, each for a stated reason. ─────
            //
            // Crumbs' arms are enum variants behind `parse_crumbs_param`, so the
            // string-arm scanner reads nothing — see `ENGINE_CLAMP_COVERAGE`.
            // This is the device #1474's defects were found on; its knob leg is
            // fully covered, its clamp leg is not.
            'builtin-crumbs': 0,
            // No parameter compared at all — see `comparedPerDevice`.
            'native-scoring': 0,
            'grand-boule': 0,
            // No Rust engine exists, so leg 3 is not blind here, it is absent.
            yeast: 0,
        });

        // The distribution must account for the total, or one of the two is
        // stale. Cheap, and it is the assertion that would have caught a
        // per-device map drifting out of step with the number above it.
        const summed = [...CENSUS.threeWayPerDevice.values()].reduce((total, count) => total + count, 0);
        expect(summed).toBe(CENSUS.threeWay.length);
    });

    it('requires every source under a split root to be classified, by identity not subtraction', () => {
        // The worst regression this file has had, closed. `sharedSources` used
        // to be computed by subtraction, so a fifth Gluten topology added
        // without an `ENGINE_SPLITS` entry became a *shared* bound that all four
        // existing alternatives were claimed to meet — census green, and then
        // `gluten.ratio@opto` reporting a clamp from a file that is not opto and
        // for an arm `opto.rs` does not have.
        //
        // Now the partition is an identity: alternatives ∪ shared must equal
        // what is on disk.
        //
        // **Stale entries are asserted first, on purpose.** A rename trips both
        // halves — the old path goes missing and the new one is unclassified —
        // and the actionable half is the one naming the entry to edit. Assert
        // the other way round and `git mv opto.rs optical.rs` reports only
        // "optical.rs is undeclared", which reads as "go add an entry" when the
        // right fix is "update the one you already have".
        //
        // `git mv` used to kill the run at module load with a raw ENOENT and
        // **zero tests executed**, so nothing named the stale entry at all.
        expect(Object.fromEntries(CENSUS.missingEngineSources)).toStrictEqual(
            Object.fromEntries([...CENSUS.missingEngineSources.keys()].map((deviceId) => [deviceId, []]))
        );

        // And the other direction: a file on disk that no entry claims. This is
        // the half that catches the added-topology case, where there is no stale
        // entry to report because none was ever written.
        expect(Object.fromEntries(CENSUS.undeclaredEngineSources)).toStrictEqual(
            Object.fromEntries([...CENSUS.undeclaredEngineSources.keys()].map((deviceId) => [deviceId, []]))
        );

        // A split's `root` duplicated `ENGINE_SOURCES` with nothing tying them
        // together, and for a split device `readEngineClamps` never reads
        // `ENGINE_SOURCES` at all — so the two could disagree indefinitely.
        for (const [deviceId, split] of Object.entries(ENGINE_SPLITS)) {
            expect(split.root).toBe(ENGINE_SOURCES[deviceId]);
        }
    });

    it('requires an engine-source decision for every device with a panel', () => {
        // `ENGINE_SOURCES` is keyed by hand and consulted by lookup, so a device
        // added to `PANEL_BINDINGS` and forgotten here read as `undefined` and
        // was treated exactly like Yeast's deliberate `null`. Making the key
        // sets identical turns "forgot the entry" into a red, and forces `null`
        // — "this device has no Rust engine" — to be written down on purpose.
        expect(Object.keys(ENGINE_SOURCES).sort()).toStrictEqual(Object.keys(PANEL_BINDINGS).sort());
        expect(ENGINE_SOURCES.yeast).toBeNull();
    });

    it('counts bindings that resolved to an id no descriptor declares', () => {
        // A binding that resolves to the *wrong* string is worse than one that
        // resolves to nothing: it is absent from `compared`, from `noKnob` and
        // from `unboundKnobs`, so every other pin stays green while a control
        // goes uncovered. `ProofImagerSection.tsx:121` was one —
        // `onPatchChange({ key: 'imgMonoBassFreq', … })` resolved to the literal
        // key name `"key"`, a phantom entry for a knob travelling 40..200.
        //
        // Asserted by identity, not count, because which ids these are is the
        // whole diagnostic value: `toaster`'s eight are pad-scoped writes that
        // share a spelling with no kit parameter, `levain`'s fifteen are
        // engine-config values, and Proof's remaining snake_case entries are
        // parameters the switch translates but the descriptor does not declare.
        expect(Object.fromEntries(CENSUS.strayBindings)).toStrictEqual({
            'builtin-crumbs': [],
            'dutch-oven': [],
            fermenter: [],
            gluten: [],
            yeast: [],
            crust: [],
            'grand-boule': [],
            'native-scoring': [],
            toaster: ['decay', 'drive', 'filterCutoff', 'lofiBits', 'lofiMix', 'pan', 'tone', 'volume'],
            levain: [
                'amount',
                'dynamicCrossfadeTime',
                'dynamicMax',
                'fastThresholdMs',
                'pan',
                'portamentoVelocityThreshold',
                'slowThresholdMs',
                'timingMaxMs',
                'tuningMaxCents',
                'vibratoDepthMax',
                'vibratoOnsetDelay',
                'vibratoRateMax',
                'vibratoRateMin',
                'vibratoVarMax',
                'volume',
            ],
            bacteria: [
                'filterEnvAttack',
                'filterEnvRelease',
                'lorenzBeta',
                'lorenzRho',
                'lorenzSigma',
                'lorenzSpeed',
                'stepSeqRate',
                'stepSeqSteps',
                'tubeBias',
            ],
            grinder: ['distance', 'positionX', 'positionY'],
            proof: ['dynBands', 'excBands', 'field', 'imgBandWidth', 'img_mono_bass_freq', 'lim_release'],
        });
    });

    it('names the arm names two files clamp differently, the seventh unreadable shape', () => {
        // `contested` was computed and forwarded and never read — a shape the
        // file's own prose claimed was enumerated in `ENGINE_CLAMP_COVERAGE`
        // while being absent from it. `gluten.ratio` and `gluten.attack` are in
        // `compared` (the presence pin even asserts `ratio` max 20), so they are
        // two-way rows for *this* reason and not one of the other six.
        expect(Object.fromEntries(CENSUS.contestedClamps)).toStrictEqual({
            'builtin-crumbs': [],
            fermenter: [],
            levain: [],
            grinder: [],
            proof: [],
            yeast: [],
            crust: [],
            'grand-boule': [],
            'native-scoring': [],
            // Gluten and Dutch Oven are ABSENT now — their intervals were
            // per-alternative, not unattributable, and are recorded as findings.
            'dutch-oven': [],
            gluten: [],
            bacteria: ['spectralBlur'],
            toaster: ['amp_decay', 'base_freq', 'noise_level', 'pitch_amount', 'pitch_decay', 'ratio', 'tone'],
        });

        // The selector each split names must be a **declared** parameter. An
        // alternative set chosen by something the user cannot address would not
        // justify per-alternative rows — the row's whole claim is "inert while
        // you have this selected", and that needs a `this` the user can select.
        for (const [deviceId, split] of Object.entries(ENGINE_SPLITS)) {
            const descriptor = BUILTIN_PLUGINS.find((candidate) => candidate.id === deviceId);
            expect(descriptor?.parameters.some((param) => param.id === split.selectorParamId)).toBe(true);
        }

        // And the split is real rather than nominal: Gluten's four topologies
        // must actually disagree on `ratio`, which is the fact that turns a
        // "contested" non-finding into two recorded dead zones.
        const gluten = readEngineClamps('gluten');
        expect(gluten.perEngine.get('vca')?.get('ratio')).toStrictEqual([1, 20]);
        expect(gluten.perEngine.get('fet')?.get('ratio')).toStrictEqual([1, 20]);
        expect(gluten.perEngine.get('diode')?.get('ratio')).toStrictEqual([1.5, 6]);
        expect(gluten.perEngine.get('opto')?.has('ratio')).toBe(false);
        expect(CENSUS.threeWay.some((row) => row.deviceId === 'gluten' && row.paramId === 'ratio')).toBe(true);
    });

    it('reads real clamps out of the Rust it claims to read', () => {
        // Presence pin for leg 3, on the same reasoning as the knob pin: if the
        // arm segmentation or the clamp regex went blind, every device would
        // report zero clamps, `threeWay` would empty, and the equality assertion
        // would pass vacuously. Pin clamps from four crates, verified by reading
        // the arm.
        expect(readEngineClamps('bacteria').shared.get('filterCutoff')).toStrictEqual([20, 20000]);
        expect(readEngineClamps('fermenter').shared.get('osc_coarse')).toStrictEqual([-24, 24]);
        expect(readEngineClamps('crust').shared.get('ceiling')).toStrictEqual([-24, 0]);
        expect(readEngineClamps('grand-boule').shared.get('velocity_curve')).toStrictEqual([0.5, 2]);
        const gluten = readEngineClamps('gluten');
        expect(gluten.shared.get('sc_hpf_freq')).toStrictEqual([20, 500]);
        expect(gluten.shared.get('sc_lpf_freq')).toStrictEqual([1000, 20000]);
        expect(
            CENSUS.threeWay
                .filter(
                    (row) => row.deviceId === 'gluten' && (row.paramId === 'scHpfFreq' || row.paramId === 'scLpfFreq')
                )
                .map((row) => row.paramId)
                .sort()
        ).toStrictEqual(['scHpfFreq', 'scLpfFreq']);

        // And the shape that must stay ABSENT. `(value / 10.0).clamp(0.0, 1.0)`
        // at `crates/daw-dsp/src/grinder/pedals.rs:36-38` bounds the transformed
        // value, not the wire domain; reading it as 0..1 would report a false
        // disagreement against a control whose wire domain is 0..10. If the
        // regex ever stops requiring `value` immediately before `.clamp`, this
        // reds.
        expect(readEngineClamps('grinder').shared.has('drive')).toBe(false);

        // Crumbs is the device #1474's defects were found on, and this scanner
        // reads NOTHING for it — the arms are enum variants behind
        // `parse_crumbs_param`, not string literals. Pinned so the gap is a
        // stated fact rather than an assumption; the day someone builds the
        // name→variant join, this reds and the note above has to be rewritten.
        expect(readEngineClamps('builtin-crumbs').shared.size).toBe(0);
    });

    it('every derivable engine clamp equals the declared range', () => {
        // Matched on (device, parameter, **engine**). Matching on the pair alone
        // would let one recorded topology silently vouch for a second one that
        // appeared later — the same "a different engine vouched for it" shape
        // `descriptorEngineParamWeld` was bitten by on `early_late`.
        const unexpected = CENSUS.clampDisagree.filter(
            (row) =>
                !KNOWN_CLAMP_DISAGREEMENTS.some(
                    (known) =>
                        known.deviceId === row.deviceId &&
                        known.paramId === row.paramId &&
                        known.engineId === row.engineId
                )
        );
        expect(
            unexpected.map(
                (row) =>
                    `${row.deviceId}.${row.paramId}${row.engineId === null ? '' : `@${row.engineId}`} declared[${row.declared.join('..')}] clamp[${row.clamp.join('..')}]`
            )
        ).toStrictEqual([]);
    });

    it('every recorded clamp disagreement is still one, with the numbers recorded', () => {
        for (const known of KNOWN_CLAMP_DISAGREEMENTS) {
            const row = CENSUS.clampDisagree.find(
                (candidate) =>
                    candidate.deviceId === known.deviceId &&
                    candidate.paramId === known.paramId &&
                    candidate.engineId === known.engineId
            );
            expect(row, `${known.deviceId}.${known.paramId} no longer disagrees — delete the row`).toBeDefined();
            expect(row!.declared).toStrictEqual(known.declared);
            expect(row!.clamp).toStrictEqual(known.clamp);
            // The direction is part of the claim, not a label: `engine-narrower`
            // means the user is offered travel the DSP discards, which is the
            // defect; `engine-wider` means the UI offers less than the DSP
            // accepts, which is not. A row whose direction flips has changed
            // meaning and must be re-judged rather than carried over.
            const narrower = known.clamp[0] > known.declared[0] || known.clamp[1] < known.declared[1];
            expect(narrower ? 'engine-narrower' : 'engine-wider').toBe(known.direction);
        }
    });

    it('names every parameter the knob leg could not reach, per device', () => {
        // The honest scope statement, asserted rather than described. These are
        // declared parameters on a device that *has* a bespoke panel, where the
        // scanner found no knob binding that id. They are NOT proof of a missing
        // control — most are booleans, mode selectors and segmented controls that
        // have no `min`/`max` at all, and the rest are knobs whose id the scanner
        // cannot read (see the unbound count below). They are listed so a reader
        // knows exactly which parameters this census says nothing about.
        //
        // Asserted by **identity**, not cardinality. The title promises names,
        // and a count does not keep that promise: a refactor that drops one
        // parameter out of `compared` while another enters leaves every count
        // unchanged and every assertion green, which is the same silent-shrink
        // failure the per-device pin above exists to stop.
        expect(Object.fromEntries(CENSUS.noKnob)).toStrictEqual({
            // Crumbs is fully covered on the knob leg: 13 of 13 declared
            // parameters bound to a knob. That matters more than the zero looks
            // — it is the device #1474's three defects were on, so the mutation
            // that re-creates one of them cannot slip through a coverage hole.
            'builtin-crumbs': [],
            // The booleans, the `saturation_type`, `shimmer_pitch` and `vintage`
            // selectors and the six Decay EQ bands. Everything else on Dutch Oven
            // resolves through the PARAM_MAP translation.
            //
            // The `decay_eq_*` six are the one entry here that *does* have
            // travel — they are not booleans or selectors. One slider
            // (`DecayEqPoint`) serves all six and names no parameter, so there
            // is nothing for leg 2 to pair; the travel lives in that file's
            // `MIN_MULT`/`MAX_MULT` constants. Listing them here and stopping
            // would be the silent coverage hole this file exists to prevent, so
            // `the Decay EQ point's own travel matches the range the descriptor
            // declares` above closes the leg by hand.
            'dutch-oven': [
                'decay_eq_0',
                'decay_eq_1',
                'decay_eq_2',
                'decay_eq_3',
                'decay_eq_4',
                'decay_eq_5',
                'freeze',
                'saturation',
                'saturation_type',
                'shimmer',
                'shimmer_pitch',
                'vintage',
            ],
            // The Tuner panel drives `a4_hz` through a numeric field rather than
            // a knob, and `mute`/`tone` are toggles.
            'native-scoring': ['a4_hz', 'mute', 'tone'],
            // Fermenter is the largest gap by far. Of these 39, 14 are choices
            // rather than knobs. The other 25 are knobs that take their id at
            // runtime: the envelope stages from a key table in
            // `EnvelopeKnobs.tsx`, the EQ bands from the band table through
            // `EffectKnobs.tsx`, the FM operators from a template. So the id
            // `ampAttack` exists in no literal the scanner can read. Making
            // these comparable means either binding them to full ids in the
            // panel, or driving the panel under jsdom and reading `aria-valuemin`
            // off the rendered `role="slider"` (`RotaryKnob.tsx:373-377`) — a
            // real option, and the obvious next census.
            fermenter: [
                'activeLayer',
                'ampAttack',
                'ampDecay',
                'ampRelease',
                'ampSustain',
                'audioModTarget',
                'eqHighFreq',
                'eqHighGain',
                'eqHighQ',
                'eqLowFreq',
                'eqLowGain',
                'eqLowQ',
                'eqMidFreq',
                'eqMidGain',
                'eqMidQ',
                'filterAttack',
                'filterDecay',
                'filterMode',
                'filterModel',
                'filterRelease',
                'filterSustain',
                'fmAlgorithm',
                'fmLevel1',
                'fmLevel2',
                'fmLevel3',
                'fmLevel4',
                'fmRatio1',
                'fmRatio2',
                'fmRatio3',
                'fmRatio4',
                'lfoShape',
                'noiseColor',
                'numLayers',
                'oscEngine',
                'oscWaveform',
                'portamentoMode',
                'reverbType',
                'samplerMode',
                'warpMode',
            ],
            // All four kit parameters are covered. **The comment that used to sit
            // here said the opposite** — that Toaster's knobs are "all pad-scoped
            // and go through `set_pad_param`" — and the source contradicts it:
            // `ToasterPanel.tsx:618-656` renders four kit-scoped `<Knob>`s on
            // exactly these ids. The real cause of the old zero was the scanner
            // requiring the id as the first call argument. A wrong stated reason
            // is worse than a bare count, because it sends the next reader to
            // look in the wrong place.
            toaster: [],
            // Five of Levain's six. **Also previously mis-stated**: the old
            // comment claimed none of its knobs drive descriptor parameters, and
            // `masterGain` does (`LevainPanel.tsx:313-321`, `max={2}`). These
            // five are toggles and mode selectors with no `min`/`max`.
            levain: ['autoDivisi', 'ensembleTiming', 'humanize', 'legatoEnabled', 'vibratoDepth'],
            gluten: [
                'allButtons',
                'autoMakeup',
                'autoRelease',
                'blendAmount',
                'blendTopology',
                'deltaListen',
                'detection',
                'extSidechain',
                'feedForward',
                'gainMatchBypass',
                'limitMode',
                'recovery',
                'scEqEnabled',
                'scHpfEnabled',
                'scLpfEnabled',
                'stereoMode',
                'style',
                'thrust',
                'topology',
            ],
            bacteria: [
                'bandCount',
                'crossoverFreq1',
                'crossoverFreq2',
                'crossoverFreq3',
                'crossoverFreq4',
                'crossoverFreq5',
                'crossoverMode',
                'crossoverSlope',
                'distortionMode',
                'filterMode',
                'globalRouting',
                'lfo1Shape',
                'lfo2Shape',
                'macro1',
                'macro2',
                'macro3',
                'macro4',
                'macro5',
                'macro6',
                'macro7',
                'macro8',
            ],
            grinder: [
                'bright',
                'channel',
                'cleanBlend',
                'couplingCapCharge',
                'engineMode',
                'fat',
                'gridConduction',
                'inputGain',
                'inputImpedance',
                'limiterThreshold',
                'micBlend',
                'millerCapacitance',
                'outputGain',
                'outputMix',
                'powerAmpBias',
                'tubeAge',
            ],
            // The scalar switch and the ceiling action cover all three ids.
            proof: [],
            // #4650 removed the four `arp_*` parameters: nothing read them, so
            // the descriptor now declares nothing and the empty list is the
            // honest pin rather than a cleared debt.
            yeast: [],
            crust: ['attackAuto', 'deltaListen', 'releaseAuto', 'satEnabled', 'truePeak'],
            // Including a `masterGain` on a shipped `max={2}` knob — #1474's
            // exact shape, uncovered, because the id is only in the action name.
            'grand-boule': ['masterGain', 'micPosition', 'soundboardSend', 'sympatheticSend'],
        });
    });

    it('counts the knobs whose parameter id it cannot read, so the gap cannot grow unseen', () => {
        // Complement of the above: elements that DO carry `min`/`max` numeric
        // bounds but bind no literal id. Every one of these is a control this
        // census is blind to. Pinned per device so a panel refactor that breaks
        // more bindings reds rather than quietly widening the blind spot.
        const perDevice = Object.fromEntries(CENSUS.unboundKnobs);
        expect(perDevice).toStrictEqual({
            'builtin-crumbs': 0,
            'dutch-oven': 0,
            // One, and it became visible rather than appearing: the A4 field's
            // bounds are `MIN_A4_REFERENCE_HZ`/`MAX_A4_REFERENCE_HZ`
            // (`Tuner/models/A4Reference.ts`), which leg 2 could not read at all
            // until it learned to follow imported references — the control used
            // to be skipped whole rather than counted. Its id lives in the
            // function name (`setA4Reference`), the same deliberately-unread
            // shape as GrandBoule's, so it stays unbound rather than guessed.
            'native-scoring': 1,
            fermenter: 3,
            // The two Euclidean fill-tool fields are UI-only pattern drafts, not
            // DSP descriptor parameters, and carry numeric bounds without ids.
            toaster: 2,
            levain: 1,
            gluten: 1,
            // The one pre-existing blind knob, plus the two XY morph crosshair
            // knobs (#2076): the morph position is deliberately not a
            // descriptor parameter — morphing resolves in the UI — so their
            // controls carry no id this census could read.
            bacteria: 3,
            grinder: 0,
            proof: 8,
            // Yeast has two blind shapes (#4650): six inline knobs — five
            // arpeggiator knobs in YeastPanel plus the groove amount — and 42
            // table-driven per-processor knobs in ProcessorScalarControls, which
            // render through a generic element and carry bounds only in data.
            // None names a descriptor parameter, so this remains 48 unbound.
            yeast: 48,
            // The ceiling field, whose id arrives through the panel's own handler.
            crust: 1,
            'grand-boule': 9,
        });

        // The table rows render through one generic `<K>` and are pinned
        // separately so a move between inline and table-driven controls cannot
        // cancel out the 48 total.
        expect(readUnboundKnobTableCount(YEAST_PROCESSOR_KNOB_TABLE)).toBe(42);
    });

    it('states the third leg’s coverage rather than implying it', () => {
        // Not decoration: this is the assertion that keeps the file honest about
        // how much of the population is three-way. If a later lane closes one of
        // these shapes — most usefully the Crumbs enum-variant join — this list
        // shrinks and the test reds, which is the prompt to come back and say so.
        // By identity, not length. A count of 7 states nothing — the title of
        // this test promises the coverage is *stated*, and a later lane could
        // have swapped one shape for another without a red. These strings are
        // the file's public claim about what leg 3 cannot see.
        expect(ENGINE_CLAMP_COVERAGE.notDerivable).toStrictEqual([
            'bare assignment (`self.x = value`, `x.set(value)`) — no interval exists',
            'one-sided (`value.max(0.0)`, `.min(n)`) — one endpoint only, the other would have to be invented',
            'clamp on a transformed value (`(value / 10.0).clamp(…)`) — bounds the result, not the wire domain',
            'unmapped clamp applied in a callee or in a sub-processor the arm delegates to',
            'const bounds with no one literal author — computed, re-exported, or a name differing modules define without a `use` saying which',
            'contested — two files in one source group clamp the same arm name to different intervals',
            'Crumbs: enum-variant arms behind `parse_crumbs_param`, not string arms',
        ]);
    });
});
