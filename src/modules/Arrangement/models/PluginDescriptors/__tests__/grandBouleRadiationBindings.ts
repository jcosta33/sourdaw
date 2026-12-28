import ts from 'typescript';

function parse(text: string): ts.SourceFile {
    return ts.createSourceFile('panel.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function nodes<T extends ts.Node>(root: ts.Node, isMatch: (node: ts.Node) => node is T): T[] {
    const found: T[] = [];
    function visit(node: ts.Node) {
        if (isMatch(node)) {
            found.push(node);
        }
        ts.forEachChild(node, visit);
    }
    visit(root);
    return found;
}

function exportedComponent(source: ts.SourceFile, name: string): ts.ArrowFunction | null {
    const variableStatements = source.statements.filter(ts.isVariableStatement);
    const variables = variableStatements.flatMap((statement) => [...statement.declarationList.declarations]);
    const declarations = variables.filter(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name
    );
    const initializer = declarations[0]?.initializer;
    return declarations.length === 1 && initializer && ts.isArrowFunction(initializer) ? initializer : null;
}

function attributes(element: ts.JsxSelfClosingElement): Map<string, ts.JsxAttribute> | null {
    const result = new Map<string, ts.JsxAttribute>();
    for (const attribute of element.attributes.properties) {
        if (!ts.isJsxAttribute(attribute)) {
            return null;
        }
        const name = attribute.name.getText();
        if (result.has(name)) {
            return null;
        }
        result.set(name, attribute);
    }
    return result;
}

function expression(attribute: ts.JsxAttribute | undefined): ts.Expression | null {
    const initializer = attribute?.initializer;
    return initializer && ts.isJsxExpression(initializer) ? (initializer.expression ?? null) : null;
}

function hasPanelCard(panel: string): boolean {
    const source = parse(panel);
    const component = exportedComponent(source, 'GrandBoulePanel');
    const imported = source.statements.filter(ts.isImportDeclaration).some((declaration) => {
        const clause = declaration.importClause;
        const names = clause?.namedBindings;
        return (
            ts.isStringLiteral(declaration.moduleSpecifier) &&
            declaration.moduleSpecifier.text === './GrandBoulePanelSections' &&
            !clause?.isTypeOnly &&
            !!names &&
            ts.isNamedImports(names) &&
            names.elements.some(
                (entry) => !entry.isTypeOnly && !entry.propertyName && entry.name.text === 'GrandBouleRadiationCard'
            )
        );
    });
    if (!component || !imported || !ts.isBlock(component.body)) {
        return false;
    }
    const returns = component.body.statements.filter(ts.isReturnStatement);
    const result = returns[0]?.expression;
    if (returns.length !== 1 || !result) {
        return false;
    }
    const cards = nodes(result, ts.isJsxSelfClosingElement).filter(
        (element) => element.tagName.getText() === 'GrandBouleRadiationCard'
    );
    const card = cards[0];
    const panelValue = card && expression(attributes(card)?.get('panel'));
    return cards.length === 1 && !!panelValue && ts.isIdentifier(panelValue) && panelValue.text === 'panel';
}

/** Attribute the structural Lid value and range. The rendered panel spec checks visibility and actions. */
export function readGrandBouleRadiationBindings(sources: {
    sections: string;
    panel: string;
}): ReadonlyMap<number, string> {
    const result = new Map<number, string>();
    if (!hasPanelCard(sources.panel)) {
        return result;
    }
    const source = parse(sources.sections);
    const card = exportedComponent(source, 'GrandBouleRadiationCard');
    if (!card) {
        return result;
    }
    const candidates = nodes(card.body, ts.isJsxSelfClosingElement).filter((element) => {
        if (element.tagName.getText(source) !== 'Knob') {
            return false;
        }
        return element.attributes.properties.some(
            (attribute) =>
                ts.isJsxAttribute(attribute) &&
                attribute.name.getText(source) === 'label' &&
                attribute.initializer &&
                ts.isStringLiteral(attribute.initializer) &&
                attribute.initializer.text === 'Lid position'
        );
    });
    const knob = candidates[0];
    if (candidates.length !== 1 || !knob) {
        return result;
    }
    const props = attributes(knob);
    const value = expression(props?.get('value'));
    const min = expression(props?.get('min'));
    const max = expression(props?.get('max'));
    if (
        !value ||
        !ts.isPropertyAccessExpression(value) ||
        !ts.isPropertyAccessExpression(value.expression) ||
        value.name.text !== 'lidPosition' ||
        value.expression.name.text !== 'config' ||
        !ts.isIdentifier(value.expression.expression) ||
        value.expression.expression.text !== 'panel' ||
        !min ||
        !ts.isNumericLiteral(min) ||
        !max ||
        !ts.isNumericLiteral(max)
    ) {
        return result;
    }
    result.set(knob.getStart(source), value.name.text);
    return result;
}
