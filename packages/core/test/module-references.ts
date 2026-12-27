import { parseAst } from "rolldown/parseAst";
import { freeIdentifiers } from "./free-identifiers.ts";

/** Source file extensions the purity check reads. */
export const SOURCE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs"] as const;

export function isSourceFile(name: string): boolean {
  return SOURCE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

export interface ModuleReference {
  /** How the module is referenced. */
  readonly via: string;
  /** The specifier, or null when it is not a plain string (a computed dynamic import or require). */
  readonly specifier: string | null;
}

/**
 * Runtime globals pure policy code has no reason to touch: the Node runtime, the global object
 * under every name, module loading, network access and code evaluation.
 */
export const BANNED_GLOBALS = [
  "process",
  "global",
  "globalThis",
  "self",
  "window",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  "Buffer",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "eval",
  "Function",
] as const;

export interface ParsedSource {
  readonly references: ModuleReference[];
  /** Banned globals the file references as free identifiers (not bound by a declaration in it). */
  readonly bannedGlobals: string[];
}

type Node = { readonly type: string; readonly [key: string]: unknown };

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/** A string literal or a template literal without substitutions, else null. */
function literal(value: unknown): string | null {
  if (!isNode(value)) return null;
  if (value.type === "Literal" && typeof value.value === "string") return value.value;
  if (value.type === "TemplateLiteral") {
    const expressions = value.expressions;
    const quasis = value.quasis;
    if (Array.isArray(expressions) && expressions.length === 0 && Array.isArray(quasis)) {
      const only: unknown = quasis[0];
      if (isNode(only) && typeof only.value === "object" && only.value !== null) {
        const cooked = (only.value as { cooked?: unknown }).cooked;
        if (typeof cooked === "string") return cooked;
      }
    }
  }
  return null;
}

function isIdentifier(value: unknown, name: string): boolean {
  return isNode(value) && value.type === "Identifier" && value.name === name;
}

/** The name of a member access (`a.b` or `a["b"]`), or null. */
function propertyName(node: Node): string | null {
  if (node.computed === true) return literal(node.property);
  const property = node.property;
  return isNode(property) && property.type === "Identifier" && typeof property.name === "string"
    ? property.name
    : null;
}

/** `name` or `globalThis.name`. */
function isGlobal(value: unknown, name: string): boolean {
  if (isIdentifier(value, name)) return true;
  return (
    isNode(value) &&
    value.type === "MemberExpression" &&
    isIdentifier(value.object, "globalThis") &&
    propertyName(value) === name
  );
}

/**
 * The module loader a call goes through, or null: `require`, `module.require` and
 * `process.getBuiltinModule` (each also through `globalThis`).
 */
function moduleLoader(callee: unknown): string | null {
  if (isGlobal(callee, "require")) return "require";
  if (!isNode(callee) || callee.type !== "MemberExpression") return null;
  const name = propertyName(callee);
  if (name === "require" && isGlobal(callee.object, "module")) return "module.require";
  if (name === "getBuiltinModule" && isGlobal(callee.object, "process")) {
    return "process.getBuiltinModule";
  }
  return null;
}

function languageOf(filename: string): "ts" | "tsx" | "js" {
  if (filename.endsWith(".tsx")) return "tsx";
  return /\.[mc]?ts$/.test(filename) ? "ts" : "js";
}

/**
 * Parses a source file and lists every module it references: static imports, re-exports,
 * dynamic imports, `require`, `module.require` and `process.getBuiltinModule` calls,
 * `import x = require()` and `import()` types, plus the banned globals it references. Throws on
 * a syntax error, so an unparseable file fails the check.
 */
export function parseSource(source: string, filename: string): ParsedSource {
  const program: unknown = parseAst(
    source,
    { lang: languageOf(filename), sourceType: "module" },
    filename,
  );
  const references: ModuleReference[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    if (isNode(value)) {
      switch (value.type) {
        case "ImportDeclaration":
        case "ExportAllDeclaration":
        case "ExportNamedDeclaration":
          if (value.source !== null && value.source !== undefined) {
            references.push({ via: value.type, specifier: literal(value.source) });
          }
          break;
        case "ImportExpression":
          references.push({ via: "dynamic import", specifier: literal(value.source) });
          break;
        case "TSImportType":
          references.push({
            via: "import type",
            specifier: literal(value.source ?? value.argument),
          });
          break;
        case "TSExternalModuleReference":
          references.push({ via: "import = require", specifier: literal(value.expression) });
          break;
        case "CallExpression":
          {
            const loader = moduleLoader(value.callee);
            if (loader !== null) {
              const args = value.arguments;
              references.push({
                via: loader,
                specifier: Array.isArray(args) ? literal(args[0]) : null,
              });
            }
          }
          break;
      }
    }
    for (const child of Object.values(value)) visit(child);
  };

  visit(program);
  const free = freeIdentifiers(program);
  return {
    references,
    bannedGlobals: BANNED_GLOBALS.filter((name) => free.has(name)),
  };
}
