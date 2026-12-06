import ts from 'typescript';



const hookEvent = /^[a-z]+\.[A-Za-z_.]+$/;
export function invalidModHooks(text) {
  const source = ts.createSourceFile('register.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const declarations = new Map();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) declarations.set(statement.name.text, true);
    if (ts.isVariableStatement(statement)) {
      const constant = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const callable = !!declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer));
        declarations.set(declaration.name.text, constant && callable);
      }
    }
  }
  const invalid = new Set();
  const visit = node => {
    if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isStringLiteral(node.arguments[0]) && hookEvent.test(node.arguments[0].text)) {
      const hook = node.arguments[node.arguments.length - 1];
      if (ts.isIdentifier(hook) && declarations.get(hook.text) !== true) invalid.add(node.arguments[0].text + ' -> ' + hook.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...invalid].sort();
}
