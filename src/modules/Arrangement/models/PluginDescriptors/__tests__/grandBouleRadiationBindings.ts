import ts from 'typescript';

type Sources = {
    sections: string;
    panel: string;
    hook: string;
    actions: string;
    primitives: string;
};

function parse(source: string): ts.SourceFile {
    return ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function descendants<T extends ts.Node>(node: ts.Node, predicate: (child: ts.Node) => child is T): T[] {
    const matches: T[] = [];
    function visit(child: ts.Node) {
        if (predicate(child)) {
            matches.push(child);
        }
        ts.forEachChild(child, visit);
    }
    visit(node);
    return matches;
}

function namedFunction(source: ts.SourceFile, name: string): ts.Node | null {
    const functions = descendants(source, ts.isFunctionDeclaration).filter((node) => node.name?.text === name);
    const variables = descendants(source, ts.isVariableDeclaration).filter(
        (node) =>
            ts.isIdentifier(node.name) &&
            node.name.text === name &&
            node.initializer &&
            ts.isArrowFunction(node.initializer)
    );
    const declarations = [...functions, ...variables];
    return declarations.length === 1 ? declarations[0]! : null;
}

function propertyPath(node: ts.Expression): string | null {
    if (ts.isIdentifier(node)) {
        return node.text;
    }
    if (ts.isPropertyAccessExpression(node)) {
        const base = propertyPath(node.expression);
        return base === null ? null : `${base}.${node.name.text}`;
    }
    return null;
}

function bindingNames(name: ts.BindingName): string[] {
    if (ts.isIdentifier(name)) {
        return [name.text];
    }
    return name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindingNames(element.name) : []));
}

function hasOnlyBindings(node: ts.Node, expected: Readonly<Record<string, number>>): boolean {
    const counts = new Map(Object.keys(expected).map((name) => [name, 0]));
    function visit(child: ts.Node) {
        let names: string[] = [];
        if (ts.isVariableDeclaration(child) || ts.isParameter(child)) {
            names = bindingNames(child.name);
        } else if (
            (ts.isFunctionDeclaration(child) ||
                ts.isClassDeclaration(child) ||
                ts.isFunctionExpression(child) ||
                ts.isClassExpression(child)) &&
            child.name
        ) {
            names = [child.name.text];
        }
        for (const name of names) {
            const count = counts.get(name);
            if (count !== undefined) {
                counts.set(name, count + 1);
            }
        }
        ts.forEachChild(child, visit);
    }
    visit(node);
    return Object.entries(expected).every(([name, count]) => counts.get(name) === count);
}

function hasCallAssignment(node: ts.Node, variable: string, call: string): boolean {
    const functionNode = ts.isVariableDeclaration(node) ? node.initializer : node;
    if (
        !functionNode ||
        (!ts.isFunctionDeclaration(functionNode) && !ts.isArrowFunction(functionNode)) ||
        !functionNode.body ||
        !ts.isBlock(functionNode.body)
    ) {
        return false;
    }
    const declarations = functionNode.body.statements
        .filter(ts.isVariableStatement)
        .flatMap((statement) => [...statement.declarationList.declarations])
        .filter((item) => ts.isIdentifier(item.name) && item.name.text === variable);
    const declaration = declarations[0];
    return (
        declarations.length === 1 &&
        !!declaration?.initializer &&
        ts.isCallExpression(declaration.initializer) &&
        propertyPath(declaration.initializer.expression) === call
    );
}

function propertyName(name: ts.PropertyName | undefined): string | null {
    if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) {
        return null;
    }
    return name.text;
}

function hasImport(source: ts.SourceFile, name: string, module: string): boolean {
    let owners = 0;
    let correct = false;
    for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement)) {
            const clause = statement.importClause;
            if (!clause) {
                continue;
            }
            if (clause.name?.text === name) {
                owners++;
            }
            const bindings = clause.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === name) {
                owners++;
            }
            if (bindings && ts.isNamedImports(bindings)) {
                for (const element of bindings.elements) {
                    if (element.name.text !== name) {
                        continue;
                    }
                    owners++;
                    correct =
                        !clause.isTypeOnly &&
                        !element.isTypeOnly &&
                        (!element.propertyName || element.propertyName.text === name) &&
                        ts.isStringLiteral(statement.moduleSpecifier) &&
                        statement.moduleSpecifier.text === module;
                }
            }
        } else if (
            ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isEnumDeclaration(statement) ||
            ts.isTypeAliasDeclaration(statement) ||
            ts.isInterfaceDeclaration(statement)
        ) {
            if (statement.name?.text === name) {
                owners++;
            }
        } else if (ts.isVariableStatement(statement)) {
            for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
                    owners++;
                }
            }
        }
    }
    return owners === 1 && correct;
}

function returnedExpression(node: ts.Node): ts.Node | null {
    const declaration = ts.isVariableDeclaration(node) ? node.initializer : node;
    if (!declaration || (!ts.isArrowFunction(declaration) && !ts.isFunctionDeclaration(declaration))) {
        return null;
    }
    const body = declaration.body;
    if (!body) {
        return null;
    }
    if (ts.isBlock(body)) {
        const returns = body.statements.filter(ts.isReturnStatement);
        return returns.length === 1 ? (returns[0]?.expression ?? null) : null;
    }
    return body;
}

function hasKnobForwarding(source: string): boolean {
    const knob = namedFunction(parse(source), 'Knob');
    if (!knob || !hasOnlyBindings(knob, { RotaryKnob: 0 })) {
        return false;
    }
    const expression = returnedExpression(knob);
    if (!expression) {
        return false;
    }
    return descendants(expression, ts.isJsxSelfClosingElement).some(
        (element) =>
            element.tagName.getText() === 'RotaryKnob' &&
            element.attributes.properties.some(
                (attribute) =>
                    ts.isJsxAttribute(attribute) &&
                    attribute.name.getText() === 'onChange' &&
                    attribute.initializer &&
                    ts.isJsxExpression(attribute.initializer) &&
                    attribute.initializer.expression &&
                    propertyPath(attribute.initializer.expression) === 'onChange'
            )
    );
}

function hasPanelCard(panel: ts.Node): boolean {
    const expression = returnedExpression(panel);
    if (!expression) {
        return false;
    }
    return descendants(expression, ts.isJsxSelfClosingElement).some(
        (element) =>
            element.tagName.getText() === 'GrandBouleRadiationCard' &&
            element.attributes.properties.some(
                (attribute) =>
                    ts.isJsxAttribute(attribute) &&
                    attribute.name.getText() === 'panel' &&
                    attribute.initializer &&
                    ts.isJsxExpression(attribute.initializer) &&
                    attribute.initializer.expression &&
                    propertyPath(attribute.initializer.expression) === 'panel'
            )
    );
}

function returnedObject(node: ts.Node): ts.ObjectLiteralExpression | null {
    const declaration = ts.isVariableDeclaration(node) ? node.initializer : node;
    if (!declaration) {
        return null;
    }
    const body = ts.isArrowFunction(declaration) || ts.isFunctionDeclaration(declaration) ? declaration.body : null;
    if (!body || !ts.isBlock(body)) {
        return null;
    }
    const returns = body.statements.filter(ts.isReturnStatement);
    const expression = returns.length === 1 ? returns[0]?.expression : null;
    return expression && ts.isObjectLiteralExpression(expression) ? expression : null;
}

function voiceActions(factory: ts.SourceFile): ts.ObjectLiteralExpression | null {
    const panel = namedFunction(factory, 'createGrandBoulePanelActions');
    const voice = namedFunction(factory, 'createGrandBouleVoiceActions');
    const editor = namedFunction(factory, 'createGrandBouleEditorActions');
    if (
        !panel ||
        !voice ||
        !editor ||
        !hasOnlyBindings(panel, { createGrandBouleVoiceActions: 0, createGrandBouleEditorActions: 0 }) ||
        !hasOnlyBindings(voice, { setGrandBouleRadiationParam: 0 })
    ) {
        return null;
    }
    const composition = returnedObject(panel);
    const voiceObject = returnedObject(voice);
    const editorObject = returnedObject(editor);
    if (!composition || !voiceObject || !editorObject || editorObject.properties.some(ts.isSpreadAssignment)) {
        return null;
    }
    const voiceNames = new Set(voiceObject.properties.map((property) => propertyName(property.name)));
    if (
        voiceNames.has(null) ||
        editorObject.properties.some((property) => {
            const name = propertyName(property.name);
            return name === null || voiceNames.has(name);
        })
    ) {
        return null;
    }
    const spreads = composition.properties;
    if (
        spreads.length !== 2 ||
        !ts.isSpreadAssignment(spreads[0]!) ||
        !ts.isCallExpression(spreads[0]!.expression) ||
        propertyPath(spreads[0]!.expression.expression) !== 'createGrandBouleVoiceActions' ||
        !ts.isSpreadAssignment(spreads[1]!) ||
        !ts.isCallExpression(spreads[1]!.expression) ||
        propertyPath(spreads[1]!.expression.expression) !== 'createGrandBouleEditorActions'
    ) {
        return null;
    }
    return voiceObject;
}

function radiationParameter(actions: ts.ObjectLiteralExpression, name: string): string | null {
    const entries = actions.properties.filter(
        (property) => ts.isPropertyAssignment(property) && propertyName(property.name) === name
    );
    const entry = entries[0];
    if (entries.length !== 1 || !entry || !ts.isPropertyAssignment(entry) || !ts.isArrowFunction(entry.initializer)) {
        return null;
    }
    const body = entry.initializer.body;
    if (
        !ts.isCallExpression(body) ||
        propertyPath(body.expression) !== 'setGrandBouleRadiationParam' ||
        body.arguments.length !== 1 ||
        !ts.isObjectLiteralExpression(body.arguments[0]!)
    ) {
        return null;
    }
    const object = body.arguments[0];
    if (!object || !ts.isObjectLiteralExpression(object)) {
        return null;
    }
    const fields = object.properties;
    const ids = fields.filter((field) => ts.isPropertyAssignment(field) && field.name.getText() === 'paramId');
    const id = ids[0];
    const value = fields.find((field) => ts.isShorthandPropertyAssignment(field) && field.name.text === 'value');
    const argument = entry.initializer.parameters[0];
    if (
        ids.length !== 1 ||
        !id ||
        !ts.isPropertyAssignment(id) ||
        !ts.isStringLiteral(id.initializer) ||
        !value ||
        !argument ||
        !ts.isIdentifier(argument.name) ||
        argument.name.text !== 'value'
    ) {
        return null;
    }
    return id.initializer.text;
}

export function readGrandBouleRadiationBindings(sources: Sources): ReadonlyMap<number, string> {
    const bindings = new Map<number, string>();
    const panelSource = parse(sources.panel);
    const panel = namedFunction(panelSource, 'GrandBoulePanel');
    const hookSource = parse(sources.hook);
    const hook = namedFunction(hookSource, 'useGrandBoulePanel');
    const sections = parse(sources.sections);
    const card = namedFunction(sections, 'GrandBouleRadiationCard');
    const actionSource = parse(sources.actions);
    const actions = voiceActions(actionSource);
    if (
        !panel ||
        !hook ||
        !card ||
        !actions ||
        !hasKnobForwarding(sources.primitives) ||
        !hasImport(panelSource, 'useGrandBoulePanel', './useGrandBoulePanel') ||
        !hasImport(panelSource, 'GrandBouleRadiationCard', './GrandBoulePanelSections') ||
        !hasImport(sections, 'Knob', './GrandBouleSectionPrimitives') ||
        !hasImport(actionSource, 'setGrandBouleRadiationParam', '../../useCases/setGrandBouleRadiationParam') ||
        !hasImport(parse(sources.primitives), 'RotaryKnob', '#/components/daw/RotaryKnob') ||
        !hasImport(hookSource, 'createGrandBoulePanelActions', './grandBoulePanelActions') ||
        !hasOnlyBindings(panel, { useGrandBoulePanel: 0, GrandBouleRadiationCard: 0, panel: 1 }) ||
        !hasOnlyBindings(hook, { createGrandBoulePanelActions: 0, actions: 1 }) ||
        !hasOnlyBindings(card, { Knob: 0, panel: 1 }) ||
        !hasCallAssignment(panel, 'panel', 'useGrandBoulePanel') ||
        !hasPanelCard(panel) ||
        !hasCallAssignment(hook, 'actions', 'createGrandBoulePanelActions')
    ) {
        return bindings;
    }
    const result = returnedObject(hook);
    if (
        !result?.properties.some(
            (property) => ts.isShorthandPropertyAssignment(property) && property.name.text === 'actions'
        )
    ) {
        return bindings;
    }

    const cardExpression = returnedExpression(card);
    if (!cardExpression) {
        return bindings;
    }
    for (const knob of descendants(cardExpression, ts.isJsxSelfClosingElement)) {
        if (knob.tagName.getText(sections) !== 'Knob') {
            continue;
        }
        const changes = knob.attributes.properties.filter(
            (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sections) === 'onChange'
        );
        const change = changes[0];
        if (
            changes.length !== 1 ||
            !change ||
            !ts.isJsxAttribute(change) ||
            !change.initializer ||
            !ts.isJsxExpression(change.initializer) ||
            !change.initializer.expression
        ) {
            continue;
        }
        const path = propertyPath(change.initializer.expression);
        if (!path?.startsWith('panel.actions.')) {
            continue;
        }
        const parameter = radiationParameter(actions, path.slice('panel.actions.'.length));
        const values = knob.attributes.properties.filter(
            (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(sections) === 'value'
        );
        const value = values[0];
        if (
            parameter !== null &&
            values.length === 1 &&
            value &&
            ts.isJsxAttribute(value) &&
            value.initializer &&
            ts.isJsxExpression(value.initializer) &&
            value.initializer.expression &&
            propertyPath(value.initializer.expression) === `panel.config.${parameter}`
        ) {
            bindings.set(knob.getStart(sections), parameter);
        }
    }
    return bindings;
}
