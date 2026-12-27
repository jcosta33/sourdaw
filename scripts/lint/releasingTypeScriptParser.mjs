// @ts-check
// Listing a typed file's tokens makes TypeScript cache every node's child list against the source
// file, which the typed program holds for the whole run. The parsed result already carries the
// tokens, so keeping those lists exhausts ESLint's heap (#9031).
import { meta, parseForESLint as parseTypeScript } from '@typescript-eslint/parser';
import ts from 'typescript';

/** @typedef {(node: import('typescript').Node, sourceFile: import('typescript').SourceFile) => void} UnsetNodeChildren */

/** @param {unknown} value @returns {value is UnsetNodeChildren} */
function isUnsetNodeChildren(value) {
    return typeof value === 'function';
}

/** @returns {UnsetNodeChildren} */
function loadUnsetNodeChildren() {
    const internal = 'unsetNodeChildren' in ts ? ts.unsetNodeChildren : undefined;
    if (!isUnsetNodeChildren(internal)) {
        throw new Error(
            'TypeScript no longer exports unsetNodeChildren, so a full lint would exhaust its heap again (#9031)'
        );
    }
    return internal;
}

const unsetNodeChildren = loadUnsetNodeChildren();

/** @param {import('typescript').SourceFile} sourceFile */
function releaseChildLists(sourceFile) {
    /** @param {import('typescript').Node} node */
    const release = (node) => {
        unsetNodeChildren(node, sourceFile);
        ts.forEachChild(node, release);
    };
    release(sourceFile);
}

// `meta` stays upstream's: the parse result is the same, so ESLint's cached results stay valid.
export const releasingTypeScriptParser = {
    meta,
    /** @type {typeof parseTypeScript} */
    parseForESLint(code, options) {
        const result = parseTypeScript(code, options);
        if (result.services.program) {
            releaseChildLists(result.services.esTreeNodeToTSNodeMap.get(result.ast));
        }
        return result;
    },
};
