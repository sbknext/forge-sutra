/**
 * Frappe dogfood fixes — package __init__.py API modules, feature naming, flows.
 */

import { describe, it, expect } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scan } from "../src/scanner.js";
import { runChecks } from "../src/checks.js";
import { buildFlows } from "../src/flows.js";
import { buildFeatures } from "../src/features.js";
import { featureFlows } from "../src/viewer/subgraph.js";
import { normaliseFrappeDotted } from "../src/util/frappe-match.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INIT_API = path.resolve(__dirname, "fixtures/frappe-init-api");

describe("python/frappe extractor — package __init__.py API (dogfood backlog)", () => {
  it("normaliseFrappeDotted strips __init__ segments", () => {
    expect(normaliseFrappeDotted("oms.services.api.__init__.create_order")).toBe(
      "oms.services.api.create_order",
    );
  });

  it("registers whitelisted functions under package path without __init__", () => {
    const { nodes } = scan(INIT_API);
    const ep = nodes.find(
      (n) =>
        n.type === "endpoint" &&
        n.name === "oms.services.api.create_order" &&
        n.file.includes("services/api/__init__.py"),
    );
    expect(ep, "create_order endpoint must use Frappe import path").toBeDefined();
  });

  it("doc_events handler resolves to __init__.py function without missing_handler", () => {
    const { nodes, edges } = scan(INIT_API);
    const issues = runChecks(nodes, edges);
    const missing = issues.filter((i) => i.kind === "missing_handler");
    expect(missing, `unexpected missing_handler: ${JSON.stringify(missing)}`).toHaveLength(0);

    const handlerId = nodes.find(
      (n) =>
        n.file.includes("services/api/__init__.py") &&
        n.name === "oms.services.api.create_order",
    )?.id;
    expect(handlerId).toBeDefined();
    const hookEdge = edges.find((e) => e.kind === "calls" && e.to === handlerId);
    expect(hookEdge).toBeDefined();
  });

  it("does not emit handler edges from commented hooks blocks", () => {
    const { edges } = scan(INIT_API);
    expect(edges.some((e) => e.to.includes(".py#method"))).toBe(false);
  });

  it("feature id is not __init__.py for doctype package marker", () => {
    const { nodes } = scan(INIT_API);
    const initModule = nodes.find((n) => n.file.endsWith("doctype/__init__.py"));
    expect(initModule?.feature).not.toBe("__init__.py");
    expect(initModule?.feature).toBe("oms");
  });

  it("feature label is human-readable (not empty/null-like)", () => {
    const { nodes, edges } = scan(INIT_API);
    const issues = runChecks(nodes, edges);
    const features = buildFeatures(nodes, issues, edges);
    for (const feat of features) {
      expect(feat.label.trim().length, `feature ${feat.id} label`).toBeGreaterThan(0);
      expect(feat.id).not.toBe("__init__.py");
    }
  });

  it("traced flows attach to the feature containing the endpoint", () => {
    const { nodes, edges } = scan(INIT_API);
    const { flows } = buildFlows(nodes, edges);
    expect(flows.length).toBeGreaterThan(0);

    const ep = nodes.find((n) => n.type === "endpoint" && n.name === "oms.services.api.create_order");
    expect(ep).toBeDefined();

    const features = buildFeatures(nodes, runChecks(nodes, edges), edges);
    const feat = features.find((f) => f.node_ids.includes(ep!.id));
    expect(feat, "endpoint feature must exist").toBeDefined();

    const graph = {
      version: 6,
      repo: "test",
      scanned_at: new Date().toISOString(),
      commit: "test",
      nodes,
      edges,
      issues: [],
      features,
      contracts: [],
      flows,
    };
    expect(featureFlows(graph, feat!).length).toBeGreaterThan(0);
  });
});
