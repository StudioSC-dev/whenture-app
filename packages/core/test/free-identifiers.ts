/**
 * Free identifiers in an oxc ESTree program: names read at runtime that no declaration in the
 * file binds, so they resolve to globals. Type-only positions are ignored, and `declare`
 * declarations bind nothing (they have no runtime value).
 *
 * The analysis errs towards reporting: a name counts as bound only where a declaration really
 * makes it visible (block scope for let, const, class and function; function scope for var;
 * parameter defaults do not see the function body).
 */

type Node = { readonly type: string; readonly [key: string]: unknown };

interface Scope {
  readonly names: Set<string>;
  readonly parent: Scope | null;
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function nodes(value: unknown): Node[] {
  return Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [];
}

function child(parent: Scope | null): Scope {
  return { names: new Set(), parent };
}

/** Keys that only ever hold types. */
const TYPE_KEYS = new Set([
  "typeAnnotation",
  "typeParameters",
  "typeArguments",
  "returnType",
  "superTypeArguments",
  "superTypeParameters",
  "implements",
]);

/** Type-only declarations, skipped whole. */
const TYPE_DECLARATIONS = new Set([
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSDeclareFunction",
]);

/** Nodes that start their own `var` scope (or hold only types), so `var` hoisting stops there. */
const VAR_BOUNDARIES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "StaticBlock",
  "TSModuleDeclaration",
  ...TYPE_DECLARATIONS,
]);

function isBound(scope: Scope | null, name: string): boolean {
  for (let s = scope; s !== null; s = s.parent) if (s.names.has(name)) return true;
  return false;
}

/** Adds every name a binding pattern declares. Default values are not declarations. */
function declarePattern(pattern: unknown, scope: Scope): void {
  if (!isNode(pattern)) return;
  switch (pattern.type) {
    case "Identifier":
      if (typeof pattern.name === "string") scope.names.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of nodes(pattern.properties)) {
        declarePattern(property.type === "RestElement" ? property.argument : property.value, scope);
      }
      return;
    case "ArrayPattern":
      for (const element of nodes(pattern.elements)) declarePattern(element, scope);
      return;
    case "AssignmentPattern":
      declarePattern(pattern.left, scope);
      return;
    case "RestElement":
      declarePattern(pattern.argument, scope);
      return;
    case "TSParameterProperty":
      declarePattern(pattern.parameter, scope);
      return;
  }
}

/** The declaration a statement carries, unwrapping `export`. */
function declarationOf(statement: Node): Node | null {
  if (
    statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration"
  ) {
    return isNode(statement.declaration) ? statement.declaration : null;
  }
  return statement;
}

/** Block-scoped declarations (and imports) made directly by `statements`. */
function declareLexical(statements: unknown, scope: Scope): void {
  for (const statement of nodes(statements)) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of nodes(statement.specifiers)) declarePattern(specifier.local, scope);
      continue;
    }
    const declaration = declarationOf(statement);
    if (declaration === null || declaration.declare === true) continue;
    switch (declaration.type) {
      case "VariableDeclaration":
        if (declaration.kind !== "var") {
          for (const declarator of nodes(declaration.declarations)) {
            declarePattern(declarator.id, scope);
          }
        }
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSModuleDeclaration":
      case "TSImportEqualsDeclaration":
        declarePattern(declaration.id, scope);
        break;
    }
  }
}

/** `var` declarations anywhere in `value`, without entering a nested `var` scope. */
function hoistVars(value: unknown, scope: Scope): void {
  if (Array.isArray(value)) {
    for (const item of value) hoistVars(item, scope);
    return;
  }
  if (!isNode(value) || VAR_BOUNDARIES.has(value.type)) return;
  if (value.type === "VariableDeclaration" && value.kind === "var" && value.declare !== true) {
    for (const declarator of nodes(value.declarations)) declarePattern(declarator.id, scope);
  }
  for (const [key, item] of Object.entries(value)) {
    if (!TYPE_KEYS.has(key)) hoistVars(item, scope);
  }
}

/** The leftmost name of `a.b.c` in `import x = a.b.c`. */
function entityRoot(value: unknown): unknown {
  return isNode(value) && value.type === "TSQualifiedName" ? entityRoot(value.left) : value;
}

export function freeIdentifiers(program: unknown): Set<string> {
  const free = new Set<string>();

  /** Expressions inside a binding pattern: defaults and computed keys. Names are not references. */
  const visitPattern = (pattern: unknown, scope: Scope): void => {
    if (!isNode(pattern)) return;
    switch (pattern.type) {
      case "Identifier":
        return;
      case "ObjectPattern":
        for (const property of nodes(pattern.properties)) {
          if (property.type === "RestElement") visitPattern(property.argument, scope);
          else {
            if (property.computed === true) visit(property.key, scope);
            visitPattern(property.value, scope);
          }
        }
        return;
      case "ArrayPattern":
        for (const element of nodes(pattern.elements)) visitPattern(element, scope);
        return;
      case "AssignmentPattern":
        visitPattern(pattern.left, scope);
        visit(pattern.right, scope);
        return;
      case "RestElement":
        visitPattern(pattern.argument, scope);
        return;
      case "TSParameterProperty":
        for (const decorator of nodes(pattern.decorators)) visit(decorator, scope);
        visitPattern(pattern.parameter, scope);
        return;
      default:
        visit(pattern, scope);
    }
  };

  /** An assignment target: identifiers here are references (assigning to a global). */
  const visitTarget = (target: unknown, scope: Scope): void => {
    if (!isNode(target)) return;
    switch (target.type) {
      case "ObjectPattern":
        for (const property of nodes(target.properties)) {
          if (property.type === "RestElement") visitTarget(property.argument, scope);
          else {
            if (property.computed === true) visit(property.key, scope);
            visitTarget(property.value, scope);
          }
        }
        return;
      case "ArrayPattern":
        for (const element of nodes(target.elements)) visitTarget(element, scope);
        return;
      case "AssignmentPattern":
        visitTarget(target.left, scope);
        visit(target.right, scope);
        return;
      case "RestElement":
        visitTarget(target.argument, scope);
        return;
      default:
        visit(target, scope);
    }
  };

  const visitStatements = (statements: unknown, scope: Scope): void => {
    for (const statement of nodes(statements)) visit(statement, scope);
  };

  const visitFunction = (fn: Node, outer: Scope): void => {
    // Parameters (and a function expression's own name) live in a scope the body nests inside,
    // so a default value never sees a declaration from the body.
    const params = child(outer);
    if (fn.type === "FunctionExpression") declarePattern(fn.id, params);
    for (const param of nodes(fn.params)) declarePattern(param, params);
    for (const param of nodes(fn.params)) visitPattern(param, params);
    const body = fn.body;
    if (isNode(body) && body.type === "BlockStatement") {
      const scope = child(params);
      hoistVars(body.body, scope);
      declareLexical(body.body, scope);
      visitStatements(body.body, scope);
    } else {
      visit(body, params);
    }
  };

  const visitChildren = (node: Node, scope: Scope): void => {
    for (const [key, value] of Object.entries(node)) {
      if (TYPE_KEYS.has(key)) continue;
      if (Array.isArray(value)) for (const item of value) visit(item, scope);
      else visit(value, scope);
    }
  };

  const visit = (value: unknown, scope: Scope): void => {
    if (!isNode(value)) return;
    const node = value;
    if (TYPE_DECLARATIONS.has(node.type) || node.declare === true) return;
    switch (node.type) {
      case "Identifier":
        if (typeof node.name === "string" && !isBound(scope, node.name)) free.add(node.name);
        return;
      case "Program":
        hoistVars(node.body, scope);
        declareLexical(node.body, scope);
        visitStatements(node.body, scope);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        visitFunction(node, scope);
        return;
      case "BlockStatement":
      case "TSModuleBlock": {
        const inner = child(scope);
        declareLexical(node.body, inner);
        visitStatements(node.body, inner);
        return;
      }
      case "StaticBlock": {
        const inner = child(scope);
        hoistVars(node.body, inner);
        declareLexical(node.body, inner);
        visitStatements(node.body, inner);
        return;
      }
      case "TSModuleDeclaration": {
        const inner = child(scope);
        hoistVars(node.body, inner);
        visit(node.body, inner);
        return;
      }
      case "TSEnumDeclaration": {
        const inner = child(scope);
        declarePattern(node.id, inner);
        const body = isNode(node.body) ? node.body.members : node.members;
        for (const member of nodes(body)) {
          if (member.computed === true) visit(member.id, inner);
          visit(member.initializer, inner);
        }
        return;
      }
      case "TSImportEqualsDeclaration":
        if (node.importKind !== "type") {
          const reference = node.moduleReference;
          if (!isNode(reference) || reference.type !== "TSExternalModuleReference") {
            visit(entityRoot(reference), scope);
          }
        }
        return;
      case "SwitchStatement": {
        visit(node.discriminant, scope);
        const inner = child(scope);
        for (const switchCase of nodes(node.cases)) declareLexical(switchCase.consequent, inner);
        for (const switchCase of nodes(node.cases)) {
          visit(switchCase.test, inner);
          visitStatements(switchCase.consequent, inner);
        }
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const inner = child(scope);
        declareLexical([node.type === "ForStatement" ? node.init : node.left], inner);
        visitChildren(node, inner);
        return;
      }
      case "CatchClause": {
        const inner = child(scope);
        declarePattern(node.param, inner);
        visitPattern(node.param, inner);
        visit(node.body, inner);
        return;
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const inner = child(scope);
        if (node.type === "ClassExpression") declarePattern(node.id, inner);
        for (const decorator of nodes(node.decorators)) visit(decorator, scope);
        visit(node.superClass, scope);
        visit(node.body, inner);
        return;
      }
      case "VariableDeclaration":
        for (const declarator of nodes(node.declarations)) {
          visitPattern(declarator.id, scope);
          visit(declarator.init, scope);
        }
        return;
      case "AssignmentExpression":
        visitTarget(node.left, scope);
        visit(node.right, scope);
        return;
      case "MemberExpression":
        visit(node.object, scope);
        if (node.computed === true) visit(node.property, scope);
        return;
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition":
      case "AccessorProperty":
      case "TSAbstractMethodDefinition":
      case "TSAbstractPropertyDefinition":
      case "TSAbstractAccessorProperty":
        for (const decorator of nodes(node.decorators)) visit(decorator, scope);
        if (node.computed === true) visit(node.key, scope);
        visit(node.value, scope);
        return;
      case "LabeledStatement":
        visit(node.body, scope);
        return;
      case "BreakStatement":
      case "ContinueStatement":
      case "MetaProperty":
      case "ImportDeclaration":
      case "ExportAllDeclaration":
        return;
      case "ExportNamedDeclaration":
        // `export type { x }` and `export { type x }` export types only: no runtime reference.
        if (node.exportKind === "type") return;
        if (isNode(node.declaration)) visit(node.declaration, scope);
        else if (node.source === null || node.source === undefined) {
          for (const specifier of nodes(node.specifiers)) {
            if (specifier.exportKind !== "type") visit(specifier.local, scope);
          }
        }
        return;
      default:
        visitChildren(node, scope);
    }
  };

  visit(program, child(null));
  return free;
}
