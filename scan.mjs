#!/usr/bin/env node
/**
 * scan.mjs — turn a folder of markdown into the mdgraph model.
 *
 * Zero dependencies. Emits exactly the shape the browser prototype and the
 * MCP server consume:
 *   { nodes: [{ id, label, path, type, cluster, content }],
 *     edges: [{ source, target, sourceLine, context }] }
 *
 * The whole point of the project lives in one function, buildGraph(). Every
 * other surface (CLI, JSON file, MCP tools, the browser) is just a consumer of
 * its output. Keep the model dumb; compute insights downstream.
 *
 * Usage:
 *   node scan.mjs [rootDir]            # print graph JSON to stdout
 *   node scan.mjs [rootDir] --out g.json
 */

import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname, resolve, basename, extname, sep } from "node:path";

const MD_EXT = new Set([".md", ".mdx"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".venv", "__pycache__"]);

// standard markdown links: [text](target)   — target may have a #anchor or "title"
const MD_LINK = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
// obsidian-style wikilinks: [[Note]] or [[Note|alias]]
const WIKILINK = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;

const toPosix = (p) => p.split(sep).join("/");

/** classify a node by filename convention — this is "typing by convention" */
function classify(relPath) {
  const name = basename(relPath).toLowerCase();
  const atRoot = !relPath.includes("/");
  if (name === "readme.md" && atRoot) return "root";
  if (["claude.md", "agents.md", "agent.md", "cursor.md", ".cursorrules", "copilot-instructions.md"].includes(name)
      || extname(name) === ".mdc") return "ai";
  return "doc";
}

/** recursively collect markdown files under root */
function walk(dir, root, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".") && entry !== ".cursorrules") continue;
    const abs = join(dir, entry);
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(abs, root, out);
    } else if (MD_EXT.has(extname(entry).toLowerCase())) {
      out.push(abs);
    }
  }
  return out;
}

/** pull links out of one file's text, skipping fenced code blocks */
function extractLinks(text) {
  const lines = text.split(/\r?\n/);
  const found = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) { inFence = !inFence; continue; }
    if (inFence) continue;

    for (const m of line.matchAll(MD_LINK)) {
      found.push({ kind: "md", target: m[2], line: i + 1, context: line.trim() });
    }
    for (const m of line.matchAll(WIKILINK)) {
      found.push({ kind: "wiki", target: m[1].trim(), line: i + 1, context: line.trim() });
    }
  }
  return found;
}

export function buildGraph(rootDir = process.cwd()) {
  const root = resolve(rootDir);
  const files = walk(root, root);

  // --- nodes ---
  const nodes = files.map((abs) => {
    const relPath = toPosix(relative(root, abs));
    const content = readFileSync(abs, "utf8");
    return {
      id: relPath,
      label: basename(relPath),
      path: relPath,
      type: classify(relPath),
      cluster: dirname(relPath) === "." ? "/" : dirname(relPath),
      content,
    };
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  // wikilink resolution table: basename-without-ext (lowercased) -> id
  const byStem = new Map();
  for (const n of nodes) {
    const stem = basename(n.id, extname(n.id)).toLowerCase();
    if (!byStem.has(stem)) byStem.set(stem, n.id);
  }

  // --- edges ---
  const edges = [];
  const seen = new Set(); // dedupe (source|target), keep first occurrence's provenance
  for (const n of nodes) {
    const fileAbs = join(root, ...n.id.split("/"));
    for (const link of extractLinks(n.content)) {
      let targetId = null;

      if (link.kind === "md") {
        const t = link.target;
        if (/^([a-z]+:)?\/\//i.test(t) || t.startsWith("mailto:") || t.startsWith("#")) continue; // external / anchor
        const clean = t.split("#")[0];
        if (!clean) continue;
        const abs = resolve(dirname(fileAbs), clean);
        const rel = toPosix(relative(root, abs));
        if (byId.has(rel)) targetId = rel;
      } else {
        targetId = byStem.get(link.target.toLowerCase()) ?? null;
      }

      if (!targetId || targetId === n.id) continue;
      const key = n.id + "|" + targetId;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: n.id, target: targetId, sourceLine: link.line, context: link.context });
    }
  }

  return { nodes, edges };
}

/* ---------- CLI ---------- */
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
  const rootDir = args.find((a, i) => !a.startsWith("--") && !(outIdx !== -1 && i === outIdx + 1)) ?? process.cwd();

  const graph = buildGraph(rootDir);
  const json = JSON.stringify(graph, null, 2);

  if (outFile) {
    writeFileSync(outFile, json);
    const orphans = graph.nodes.filter(n => !graph.edges.some(e => e.source === n.id || e.target === n.id)).length;
    console.error(`scanned ${graph.nodes.length} files, ${graph.edges.length} links, ${orphans} orphans -> ${outFile}`);
  } else {
    process.stdout.write(json + "\n");
  }
}
