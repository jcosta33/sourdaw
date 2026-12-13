import { lstatSync, readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';

import ts from 'typescript';

const WORKLET_ROOT = 'public/audio/worklets';

/** Validate only JavaScript shipped directly under the public worklet tree. */
export function checkPublicAudioWorklets(root: string): string[] {
    let directory = resolve(root);
    for (const part of WORKLET_ROOT.split('/')) {
        directory = resolve(directory, part);
        if (lstatSync(directory).isSymbolicLink()) {
            throw new Error(`public audio worklet directory is a symlink: ${directory}`);
        }
    }
    if (lstatSync(resolve(root)).isSymbolicLink()) {
        throw new Error(`public audio worklet root is a symlink: ${root}`);
    }

    const paths: string[] = [];
    function discover(relativeDirectory: string): void {
        for (const entry of readdirSync(resolve(root, relativeDirectory), { withFileTypes: true })) {
            const path = posix.join(relativeDirectory, entry.name);
            if (entry.isSymbolicLink()) {
                throw new Error(`public audio worklet path is a symlink: ${path}`);
            }
            if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(entry.name)) {
                throw new Error(`unsupported public audio worklet path: ${path}`);
            }
            if (entry.isDirectory()) {
                discover(path);
            } else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) {
                paths.push(path);
            } else {
                throw new Error(`unsupported public audio worklet entry: ${path}`);
            }
        }
    }
    discover(WORKLET_ROOT);
    paths.sort();
    const sources = new Set(paths);

    const program = ts.createProgram(
        paths.map((path) => resolve(root, path)),
        { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, types: [] }
    );
    for (const path of paths) {
        const sourceFile = program.getSourceFile(resolve(root, path));
        if (!sourceFile) {
            throw new Error(`cannot read public audio worklet source: ${path}`);
        }
        const file: ts.SourceFile = sourceFile;
        const [diagnostic] = program.getSyntacticDiagnostics(file);
        if (diagnostic) {
            const line = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
            throw new Error(
                `${path}:${line}: invalid JavaScript: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
            );
        }
        function reject(node: ts.Node, target: string, reason: string): never {
            const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
            throw new Error(`${path}:${line}: ${reason}: ${target}`);
        }
        function visit(node: ts.Node): void {
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                reject(node, node.getText(file), 'dynamic import is unsupported');
            }
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
                const specifier = node.moduleSpecifier;
                if (!ts.isStringLiteral(specifier)) {
                    reject(specifier, specifier.getText(file), 'unsupported module target');
                }
                const target = specifier.text;
                if (!/^\.{1,2}\/[A-Za-z0-9_./-]+\.(?:js|mjs)$/.test(target) || target.split('/').includes('')) {
                    reject(specifier, target, 'unsupported module target');
                }
                const resolved = posix.normalize(posix.join(posix.dirname(path), target));
                if (!sources.has(resolved)) {
                    reject(specifier, target, 'module target is outside the shipped worklet tree or missing');
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(file);
    }
    return paths;
}
