/**
 * Python / Frappe extractor — whitelist endpoints, DocType controllers, hooks.
 */

import path from "node:path";
import fs from "node:fs";
import type { Extractor, ExtractorInput, ExtractorResult } from "../extractor.js";
import type { SutraNode, SutraEdge, NodeType } from "../types.js";
import { loadExternalHosts } from "../external-hosts.js";
import { makeNodeId, relPosix, httpTargetId } from "../util/ids.js";
import {
  parsePythonModule,
  hasWhitelistDecorator,
  isDocumentController,
  isControllerHook,
  parseHooksAssignments,
  parseModuleImports,
  parseAppName,
  extractCallsInBody,
  type PyCallSite,
  type PyImportMap,
} from "../util/python-ast.js";
import { normaliseFrappeDotted } from "../util/frappe-match.js";
import Parser from "tree-sitter";
import Python from "tree-sitter-python";

const PY_LANGUAGE = "python-frappe" as const;

const PY_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "__pycache__",
  "dist",
  "build",
  ".frappe",
  "sites",
  ".sutra",
]);

function pyNode(base: Omit<SutraNode, "language">): SutraNode {
  return { ...base, language: PY_LANGUAGE };
}

function featureFor(rel: string): string {
  const parts = rel.split("/");
  if (parts.length <= 1) return "root";

  // Bench layout: apps/<appname>/... → group by app folder name
  const appsIdx = parts.indexOf("apps");
  if (appsIdx >= 0 && parts.length > appsIdx + 1) {
    return parts[appsIdx + 1]!;
  }

  const doctypeIdx = parts.indexOf("doctype");
  if (doctypeIdx >= 0 && parts.length > doctypeIdx + 1) {
    const name = parts[doctypeIdx + 1]!;
    // Skip package markers like doctype/__init__.py
    if (name !== "__init__.py" && !name.endsWith(".py")) {
      return name;
    }
  }

  // Standard Frappe app package: <app>/<app>/module/... → module segment
  if (parts.length >= 3 && parts[0] === parts[1]) {
    const seg = parts[2] ?? parts[0]!;
    if (seg === "__init__.py" || seg.endsWith(".py")) {
      return parts[0]!;
    }
    return seg;
  }

  return parts[0] ?? "root";
}

function collectPyFiles(root: string): string[] {
  const results: string[] = [];
  function walk(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!PY_EXCLUDED_DIRS.has(e.name)) walk(full);
      } else if (e.isFile() && e.name.endsWith(".py")) {
        results.push(full);
      }
    }
  }
  walk(root);
  return results;
}

/** Detect Frappe app layout: hooks.py + doctype tree. */
export function isFrappeRepo(repoRoot: string): boolean {
  const hooksAtRoot = fs.existsSync(path.join(repoRoot, "hooks.py"));
  const hooksInApps = collectPyFiles(repoRoot).some((f) =>
    f.endsWith(`${path.sep}hooks.py`) && f.includes(`${path.sep}apps${path.sep}`),
  );
  if (!hooksAtRoot && !hooksInApps) return false;

  const hasDoctype = collectPyFiles(repoRoot).some((f) =>
    f.includes(`${path.sep}doctype${path.sep}`),
  );
  return hasDoctype;
}

/** `myapp/api/widget.py` → `myapp.api.widget` */
function modulePathFromRel(rel: string): string {
  const noExt = rel.replace(/\.py$/, "");
  return noExt.split("/").join(".");
}

/**
 * Derive the app-root module path by stripping the bench `apps/<appname>/`
 * prefix when present, or resolving relative to the enclosing hooks.py scope.
 */
function appModulePath(
  rel: string,
  hooksScopes: Array<{ hooksDir: string; appName: string }>,
): string {
  const full = modulePathFromRel(rel);
  const benchMatch = full.match(/^apps\.[^.]+\.(.+)$/);
  if (benchMatch) return benchMatch[1]!;

  let best: { hooksDir: string; appName: string } | null = null;
  for (const scope of hooksScopes) {
    if (scope.hooksDir === ".") {
      if (!best || best.hooksDir === ".") best = scope;
      continue;
    }
    const prefix = `${scope.hooksDir}/`;
    if (rel.startsWith(prefix) || rel === scope.hooksDir) {
      if (!best || scope.hooksDir.length > best.hooksDir.length) best = scope;
    }
  }

  if (!best) return full;

  const tail =
    best.hooksDir === "."
      ? rel
      : rel.startsWith(`${best.hooksDir}/`)
        ? rel.slice(best.hooksDir.length + 1)
        : rel;
  let suffix = tail;
  if (suffix.startsWith(`${best.appName}/`)) {
    suffix = suffix.slice(best.appName.length + 1);
  }
  const suffixMod = modulePathFromRel(suffix);
  return `${best.appName}.${suffixMod}`;
}

/** `myapp.events.handlers.on_submit` → candidate file paths for handler resolution. */
function dottedToFileCandidates(dotted: string): Array<{ rel: string; fn: string }> {
  const norm = normaliseFrappeDotted(dotted);
  const parts = norm.split(".");
  const fn = parts.pop() ?? dotted;
  const dir = parts.join("/");
  return [
    { rel: `${dir}/__init__.py`, fn },
    { rel: `${dir}.py`, fn },
  ];
}

function qualifiedSymbol(modulePath: string, name: string, className?: string): string {
  if (className) return `${className}.${name}`;
  return name;
}

let pyParser: Parser | null = null;

function getPyParser(): Parser {
  if (!pyParser) {
    pyParser = new Parser();
    pyParser.setLanguage(Python as unknown as Parser.Language);
  }
  return pyParser;
}

/**
 * Chase re-exports from `__init__.py` files.
 *
 * Maps `pkg.symbol` → `pkg.submodule.symbol` so that:
 *   from myapp.handlers import process_return
 * resolves to `myapp.handlers.return_handler.process_return` when
 * `myapp/handlers/__init__.py` contains `from .return_handler import process_return`.
 *
 * Built during pass 1 when a `__init__.py` is encountered. Only one level of
 * indirection is followed (enough for the Frappe re-export pattern).
 */
function buildReExportMap(
  initFiles: Array<{ appModPath: string; source: string }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const { appModPath, source } of initFiles) {
    // Pass `pkg.__init__` as currentModPath so that relative imports resolve
    // within the package: `.sibling` in `myapp.handlers.__init__` correctly
    // gives `myapp.handlers.sibling` (1 dot drops `__init__` → package stays).
    const currentModPath = `${appModPath}.__init__`;
    const imports = parseModuleImports(source, currentModPath);
    for (const [alias, resolved] of imports.modules) {
      // Register as `pkg.alias → resolved` (= `pkg.submod.symbol`)
      map.set(`${appModPath}.${alias}`, resolved);
    }
  }
  return map;
}

function resolveSimpleCall(
  modPath: string,
  name: string,
  imports: PyImportMap,
  fnByDotted: Map<string, string>,
  reExportMap?: Map<string, string>,
): string | null {
  const local = `${modPath}.${name}`;
  const localId = fnByDotted.get(local);
  if (localId) return localId;
  const imp = imports.modules.get(name);
  if (imp) {
    const impId = fnByDotted.get(imp);
    if (impId) return impId;
    // imp resolved to e.g. `myapp.handlers.process_return` which is a re-export
    // alias — chase through re-export map to the ultimate definition
    if (reExportMap) {
      const ultimate = reExportMap.get(imp);
      if (ultimate) {
        const ultimateId = fnByDotted.get(ultimate);
        if (ultimateId) return ultimateId;
      }
    }
  }
  return fnByDotted.get(name) ?? null;
}

function resolveAttributeCall(
  modPath: string,
  className: string | undefined,
  receiver: string,
  method: string,
  imports: PyImportMap,
  fnByDotted: Map<string, string>,
): string | null {
  if (receiver === "self" && className) {
    const dotted = `${modPath}.${className}.${method}`;
    return fnByDotted.get(dotted) ?? null;
  }
  const recvMod = imports.modules.get(receiver);
  if (recvMod) {
    return fnByDotted.get(`${recvMod}.${method}`) ?? fnByDotted.get(method) ?? null;
  }
  const asMod = `${modPath}.${receiver}.${method}`;
  return fnByDotted.get(asMod) ?? null;
}

function emitCallSiteEdges(
  fromId: string,
  site: PyCallSite,
  modPath: string,
  className: string | undefined,
  imports: PyImportMap,
  fnByDotted: Map<string, string>,
  edges: SutraEdge[],
  reExportMap?: Map<string, string>,
): void {
  if (site.frappeMethod) {
    const targetId = fnByDotted.get(site.frappeMethod);
    if (targetId) {
      edges.push({
        from: fromId,
        to: targetId,
        kind: "calls",
        provenance: "ast-exact",
      });
      return;
    }
    edges.push({
      from: fromId,
      to: httpTargetId("POST", `/api/method/${site.frappeMethod}`),
      kind: "http",
      provenance: "ast-exact",
    });
    return;
  }

  if (site.requestsHttpMethod && site.requestsUrl) {
    // AC2: relative /api/method/<dotted> paths may resolve to an in-repo endpoint node.
    // Strip the prefix and look up the dotted method string in fnByDotted.
    // Only relative paths (no host) qualify — external hosts keep their httpTargetId.
    const API_METHOD_PREFIX = "/api/method/";
    if (!site.requestsHost && site.requestsUrl.startsWith(API_METHOD_PREFIX)) {
      const dotted = site.requestsUrl.slice(API_METHOD_PREFIX.length);
      const targetId = dotted ? fnByDotted.get(dotted) : undefined;
      if (targetId) {
        edges.push({
          from: fromId,
          to: targetId,
          kind: "http",
          provenance: "ast-exact",
        });
        return;
      }
    }
    edges.push({
      from: fromId,
      to: httpTargetId(site.requestsHttpMethod, site.requestsUrl, site.requestsHost),
      kind: "http",
      provenance: "ast-exact",
    });
    return;
  }

  if (site.simpleName) {
    const to = resolveSimpleCall(modPath, site.simpleName, imports, fnByDotted, reExportMap);
    if (to && to !== fromId) {
      edges.push({ from: fromId, to, kind: "calls", provenance: "ast-exact" });
    }
    return;
  }

  if (site.receiver && site.method) {
    const to = resolveAttributeCall(
      modPath,
      className,
      site.receiver,
      site.method,
      imports,
      fnByDotted,
    );
    if (to && to !== fromId) {
      edges.push({
        from: fromId,
        to,
        kind: "calls",
        provenance: fnByDotted.has(`${modPath}.${site.receiver}.${site.method}`)
          ? "ast-exact"
          : "heuristic",
      });
    }
  }
}

function extractBodyEdgesForFile(
  absPath: string,
  source: string,
  rel: string,
  modPath: string,
  appModPath: string,
  fnByDotted: Map<string, string>,
  nodeIdBySymbol: Map<string, string>,
  edges: SutraEdge[],
  reExportMap?: Map<string, string>,
): void {
  const tree = getPyParser().parse(source);
  const imports = parseModuleImports(source, appModPath);

  function processFunctionDef(
    fnNode: Parser.SyntaxNode,
    className?: string,
  ): void {
    const nameNode = fnNode.childForFieldName("name");
    if (!nameNode) return;
    const sym = qualifiedSymbol(modPath, nameNode.text, className);
    const fromId = nodeIdBySymbol.get(sym) ?? makeNodeId(rel, sym);
    const body = fnNode.childForFieldName("body");
    for (const site of extractCallsInBody(body, source)) {
      // Use appModPath for resolution: fnByDotted is keyed by app-root paths,
      // matching how Frappe imports are written in bench layouts.
      emitCallSiteEdges(fromId, site, appModPath, className, imports, fnByDotted, edges, reExportMap);
    }
  }

  function walkFunctions(node: Parser.SyntaxNode, className?: string): void {
    for (const child of node.namedChildren) {
      if (child.type === "function_definition") {
        processFunctionDef(child, className);
      } else if (child.type === "decorated_definition") {
        const inner = child.namedChildren.find((c) => c.type === "function_definition");
        if (inner) processFunctionDef(inner, className);
      } else if (child.type === "class_definition") {
        const clsName = child.childForFieldName("name")?.text;
        if (clsName) walkFunctions(child, clsName);
      }
    }
  }

  walkFunctions(tree.rootNode);
}

export class PythonFrappeExtractor implements Extractor {
  readonly language = PY_LANGUAGE;

  matches(filePath: string): boolean {
    return filePath.endsWith(".py");
  }

  appliesTo(repoRoot: string): boolean {
    return isFrappeRepo(repoRoot);
  }

  extract(input: ExtractorInput): ExtractorResult {
    const absRoot = path.resolve(input.repoRoot);
    const pyFiles = collectPyFiles(absRoot);
    const nodes: SutraNode[] = [];
    const edges: SutraEdge[] = [];

    /** dotted module path → node id */
    const fnByDotted = new Map<string, string>();
    /** module-relative symbol → node id */
    const nodeIdBySymbol = new Map<string, string>();
    /**
     * Accumulates __init__.py files for re-export map construction after pass 1.
     * Each entry: appModPath (= package dotted path) + source text.
     */
    const initFileBuf: Array<{ appModPath: string; source: string }> = [];

    const hooksScopes: Array<{ hooksDir: string; appName: string }> = [];
    for (const absPath of pyFiles) {
      if (path.basename(absPath) !== "hooks.py") continue;
      const rel = relPosix(absRoot, absPath);
      let source: string;
      try {
        source = fs.readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
      const appName = parseAppName(source);
      if (!appName) continue;
      const hooksDir = path.posix.dirname(rel);
      hooksScopes.push({ hooksDir: hooksDir === "" ? "." : hooksDir, appName });
    }

    for (const absPath of pyFiles) {
      const rel = relPosix(absRoot, absPath);
      if (rel.endsWith("hooks.py")) continue;

      let source: string;
      try {
        source = fs.readFileSync(absPath, "utf8");
      } catch {
        continue;
      }

      const modPath = modulePathFromRel(rel);
      // App-root module path: strips `apps/<appname>/` prefix for bench layouts
      // so resolver keys match how Frappe imports are written (`from inv.api.x import fn`)
      const appModPath = appModulePath(rel, hooksScopes);
      const feat = featureFor(rel);
      const isInitFile = path.basename(absPath) === "__init__.py";
      const pkgModPath =
        isInitFile && appModPath.endsWith(".__init__")
          ? appModPath.slice(0, -".__init__".length)
          : appModPath;

      // Collect __init__.py files to build the re-export map after pass 1.
      if (isInitFile) {
        initFileBuf.push({ appModPath: pkgModPath, source });
      }

      const ast = parsePythonModule(source);

      const moduleId = makeNodeId(rel);
      nodes.push(
        pyNode({
          id: moduleId,
          type: "module",
          name: rel,
          file: rel,
          line: 1,
          data_shape: null,
          feature: feat,
        }),
      );

      for (const fn of ast.functions) {
        const sym = qualifiedSymbol(modPath, fn.name);
        const nodeId = makeNodeId(rel, sym);
        // Frappe import path: package __init__.py registers under pkg path, not pkg.__init__
        const frappeDotted = isInitFile ? `${pkgModPath}.${fn.name}` : `${modPath}.${fn.name}`;
        fnByDotted.set(frappeDotted, nodeId);
        fnByDotted.set(`${modPath}.${fn.name}`, nodeId);
        // Also key by app-root path (matches bench imports like `from inv.api.x import fn`)
        if (appModPath !== modPath) {
          fnByDotted.set(`${appModPath}.${fn.name}`, nodeId);
          if (isInitFile) {
            fnByDotted.set(`${pkgModPath}.${fn.name}`, nodeId);
          }
        }
        nodeIdBySymbol.set(qualifiedSymbol(modPath, fn.name), nodeId);

        if (hasWhitelistDecorator(fn.decorators)) {
          nodes.push(
            pyNode({
              id: nodeId,
              type: "endpoint",
              name: frappeDotted,
              file: rel,
              line: fn.line,
              data_shape: fn.firstParamType,
              feature: feat,
              provenance: "ast-exact",
            }),
          );
        } else {
          nodes.push(
            pyNode({
              id: nodeId,
              type: "function",
              name: fn.name,
              file: rel,
              line: fn.line,
              data_shape: fn.firstParamType,
              feature: feat,
              provenance: "ast-exact",
            }),
          );
        }
      }

      for (const cls of ast.classes) {
        if (!isDocumentController(cls.bases)) continue;
        const classSym = cls.name;
        const classId = makeNodeId(rel, classSym);
        fnByDotted.set(`${modPath}.${cls.name}`, classId);
        if (appModPath !== modPath) {
          fnByDotted.set(`${appModPath}.${cls.name}`, classId);
        }
        nodes.push(
          pyNode({
            id: classId,
            type: "handler",
            name: cls.name,
            file: rel,
            line: cls.line,
            data_shape: null,
            feature: feat,
            provenance: "ast-exact",
          }),
        );

        for (const method of cls.methods) {
          const methodSym = `${cls.name}.${method.name}`;
          const methodId = makeNodeId(rel, methodSym);
          const dotted = `${modPath}.${cls.name}.${method.name}`;
          fnByDotted.set(dotted, methodId);
          if (appModPath !== modPath) {
            fnByDotted.set(`${appModPath}.${cls.name}.${method.name}`, methodId);
          }
          nodeIdBySymbol.set(methodSym, methodId);
          const nodeType: NodeType = isControllerHook(method.name) ? "handler" : "function";
          nodes.push(
            pyNode({
              id: methodId,
              type: nodeType,
              name: methodSym,
              file: rel,
              line: method.line,
              data_shape: method.firstParamType,
              feature: feat,
              provenance: "ast-exact",
            }),
          );
        }
      }
    }

    // Build re-export map from collected __init__.py files.
    // Maps `pkg.symbol` → `pkg.submodule.symbol` so that callers who import
    // a symbol via a package's __init__ re-export reach the ultimate definition.
    const reExportMap = buildReExportMap(initFileBuf);

    for (const absPath of pyFiles) {
      const rel = relPosix(absRoot, absPath);
      if (rel.endsWith("hooks.py")) continue;
      let source: string;
      try {
        source = fs.readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
      const modPath = modulePathFromRel(rel);
      const appModPath = appModulePath(rel, hooksScopes);
      extractBodyEdgesForFile(
        absPath,
        source,
        rel,
        modPath,
        appModPath,
        fnByDotted,
        nodeIdBySymbol,
        edges,
        reExportMap,
      );
    }

    const resolveHandler = (dotted: string): string => {
      const normalized = normaliseFrappeDotted(dotted);
      const exact = fnByDotted.get(dotted) ?? fnByDotted.get(normalized);
      if (exact) return exact;

      for (const { rel, fn } of dottedToFileCandidates(normalized)) {
        const candidate = makeNodeId(rel, fn);
        if (nodes.some((n) => n.id === candidate)) return candidate;
      }

      const fallback = dottedToFileCandidates(normalized)[1] ?? dottedToFileCandidates(normalized)[0]!;
      return makeNodeId(fallback.rel, fallback.fn);
    };

    const handlerResolved = (dotted: string): boolean =>
      fnByDotted.has(dotted) || fnByDotted.has(normaliseFrappeDotted(dotted));

    const hooksFiles = pyFiles.filter((f) => path.basename(f) === "hooks.py");
    for (const hooksPath of hooksFiles) {
      const rel = relPosix(absRoot, hooksPath);
      let source: string;
      try {
        source = fs.readFileSync(hooksPath, "utf8");
      } catch {
        continue;
      }
      const { docEvents, schedulerJobs } = parseHooksAssignments(source);

      for (const ev of docEvents) {
        const eventId = makeNodeId(rel, `doc_events:${ev.doctype}:${ev.event}`);
        nodes.push(
          pyNode({
            id: eventId,
            type: "handler",
            name: `doc_events:${ev.doctype}:${ev.event}`,
            file: rel,
            line: 1,
            data_shape: null,
            feature: "hooks",
            provenance: "heuristic",
          }),
        );
        const targetId = resolveHandler(ev.handler);
        edges.push({
          from: eventId,
          to: targetId,
          kind: "calls",
          provenance: handlerResolved(ev.handler) ? "ast-exact" : "heuristic",
        });
      }

      for (const job of schedulerJobs) {
        const schedId = makeNodeId(rel, `scheduler:${job.schedule}:${job.handler}`);
        nodes.push(
          pyNode({
            id: schedId,
            type: "handler",
            name: `scheduler:${job.schedule}`,
            file: rel,
            line: 1,
            data_shape: null,
            feature: "hooks",
            provenance: "heuristic",
          }),
        );
        const targetId = resolveHandler(job.handler);
        edges.push({
          from: schedId,
          to: targetId,
          kind: "calls",
          provenance: handlerResolved(job.handler) ? "ast-exact" : "heuristic",
        });
      }
    }

    for (const host of loadExternalHosts(absRoot)) {
      const label = `EXTERNAL ${host}`;
      const nodeId = makeNodeId("external-hosts", label);
      if (!nodes.find((n) => n.id === nodeId)) {
        nodes.push(
          pyNode({
            id: nodeId,
            type: "route",
            name: label,
            file: "external-hosts",
            line: 1,
            data_shape: label,
            feature: "external",
            provenance: "heuristic",
          }),
        );
      }
    }

    return { nodes, edges };
  }
}

/** Exposed for CLI scan summary. */
export { PY_LANGUAGE };
