import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const workerBoundary = vi.hoisted(() => ({
    construct: vi.fn((_source: string, _options: unknown) => undefined),
    unref: vi.fn(),
    terminate: vi.fn(),
}));

vi.mock('node:worker_threads', () => ({
    Worker: class {
        constructor(source: string, options: unknown) {
            workerBoundary.construct(source, options);
        }
        unref = workerBoundary.unref;
        terminate = workerBoundary.terminate;
    },
}));

import { spawnShutdownWatchdog } from '../shutdown.js';

// This deliberately checks loader syntax in this small source, not a security sandbox.
const workerDependenciesAllowed = (source: string): boolean => {
    const file = ts.createSourceFile('watchdog.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const invalidNodes: ts.Node[] = [];
    let permittedRequires = 0;
    const visit = (node: ts.Node): void => {
        if (
            ts.isImportDeclaration(node) ||
            ts.isExportDeclaration(node) ||
            (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
        ) {
            invalidNodes.push(node);
        }
        if (
            ts.isIdentifier(node) &&
            ['require', 'module', 'eval', 'Function', 'getBuiltinModule'].includes(node.text)
        ) {
            if (node.text !== 'require' || !ts.isCallExpression(node.parent) || node.parent.expression !== node) {
                invalidNodes.push(node);
            } else {
                const specifier = node.parent.arguments[0];
                if (
                    node.parent.arguments.length !== 1 ||
                    specifier === undefined ||
                    !ts.isStringLiteral(specifier) ||
                    specifier.text !== 'node:worker_threads'
                ) {
                    invalidNodes.push(node);
                } else {
                    permittedRequires += 1;
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return invalidNodes.length === 0 && permittedRequires === 1;
};

describe('shutdown watchdog worker boundary', () => {
    beforeEach(() => vi.clearAllMocks());

    it('constructs the Node eval worker, unreferences it and terminates it at most once', () => {
        const watchdog = spawnShutdownWatchdog(123, 456);
        expect(workerBoundary.construct).toHaveBeenCalledTimes(1);
        const call = workerBoundary.construct.mock.calls[0];
        if (call === undefined) {
            throw new Error('watchdog worker was not constructed');
        }
        const [source, options] = call;
        expect(options).toEqual({
            eval: true,
            workerData: { deadlineMs: 123, targetPid: 456 },
        });
        expect(workerBoundary.unref).toHaveBeenCalledTimes(1);
        expect(workerBoundary.terminate).not.toHaveBeenCalled();
        watchdog.disarm();
        watchdog.disarm();
        expect(workerBoundary.terminate).toHaveBeenCalledTimes(1);
        expect(workerDependenciesAllowed(source)).toBe(true);
    });

    it.each([
        ["require('node:worker_threads')", true],
        ["require('./renderer')", false],
        ["require('electron')", false],
        ['require(name)', false],
        ["import('./renderer.js')", false],
        ["import x from 'electron'", false],
        ['const load = require', false],
        ["process.getBuiltinModule('fs')", false],
    ] as const)('classifies dependency syntax %s', (source, allowed) => {
        const candidate = allowed ? source : `require('node:worker_threads'); ${source}`;
        expect(workerDependenciesAllowed(candidate)).toBe(allowed);
    });
});
