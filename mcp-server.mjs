#!/usr/bin/env node
/**
 * mcp-server.mjs — expose a repo's markdown graph to Claude / any MCP host.
 *
 * The graph is not just a picture here; it's a retrieval index. Instead of an
 * agent loading every .md into context, it:
 *   1. calls get_project_map for a cheap, content-free overview of the docs,
 *   2. calls get_context(entry) to pull ONLY the files reachable from an entry
 *      point — the token-efficient "what do I need to read to understand X".
 *
 * Tools:
 *   get_project_map  structural overview (no file bodies) + derived insights
 *   read_doc         one file's raw markdown by path
 *   get_context      BFS reachable set from an entry node (optionally with bodies)
 *   find_orphans     docs nothing links to
 *
 * Run:  node mcp-server.mjs /path/to/repo
 * (defaults to CWD if no path given)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { buildGraph } from "./scan.mjs";

const ROOT = process.argv[2] || process.cwd();

// Rebuild on every call so results are never stale. Repos are small; scanning
// is milliseconds. Swap for a cached build + fs.watch if you ever point this at
// something huge.
const graph = () => buildGraph(ROOT);

/* ---------- derivations over the model (never stored) ---------- */
const deg = (g, id) => {
  let inb = 0, out = 0;
  for (const e of g.edges) { if (e.source === id) out++; if (e.target === id) inb++; }
  return { inb, out };
};
const isOrphan = (g, id) => !g.edges.some((e) => e.source === id || e.target === id);

/** directed BFS: everything reachable FROM startId by following links */
function reachableFrom(g, startId) {
  const seen = new Set([startId]);
  const order = [startId];
  const q = [startId];
  while (q.length) {
    const cur = q.shift();
    for (const e of g.edges) {
      if (e.source === cur && !seen.has(e.target)) {
        seen.add(e.target); order.push(e.target); q.push(e.target);
      }
    }
  }
  return order; // BFS order = suggested read order
}

const wordCount = (t) => (t.trim().match(/\S+/g) || []).length;

/** resolve a user-supplied path/label to a node, tolerantly */
function resolveNode(g, ref) {
  const r = ref.trim().toLowerCase();
  return (
    g.nodes.find((n) => n.id.toLowerCase() === r) ||
    g.nodes.find((n) => n.label.toLowerCase() === r) ||
    g.nodes.find((n) => n.id.toLowerCase().endsWith("/" + r)) ||
    g.nodes.find((n) => n.label.toLowerCase() === r + ".md") ||
    null
  );
}
const near = (g, ref) =>
  g.nodes.map((n) => n.id).filter((id) => id.toLowerCase().includes(ref.trim().toLowerCase())).slice(0, 5);

/* ---------- server ---------- */
const server = new McpServer({ name: "mdgraph", version: "0.1.0" });

server.registerTool(
  "get_project_map",
  {
    title: "Get project map",
    description:
      "Structural overview of the repo's markdown docs WITHOUT their contents — " +
      "the cheap way to orient before reading anything. Returns each doc's type, " +
      "cluster, link counts and orphan/reachable flags, plus the edge list and the " +
      "root doc. Start here, then use get_context or read_doc to pull actual text.",
    inputSchema: {},
  },
  async () => {
    const g = graph();
    const root = g.nodes.find((n) => n.type === "root") ?? g.nodes[0];
    const reach = root ? new Set(reachableFrom(g, root.id)) : new Set();
    const nodes = g.nodes.map((n) => {
      const d = deg(g, n.id);
      return {
        id: n.id, type: n.type, cluster: n.cluster,
        linkedFrom: d.inb, linksOut: d.out,
        orphan: isOrphan(g, n.id),
        reachableFromRoot: reach.has(n.id),
        words: wordCount(n.content),
      };
    });
    const out = {
      root: root?.id ?? null,
      counts: {
        files: g.nodes.length,
        links: g.edges.length,
        orphans: nodes.filter((n) => n.orphan).length,
        reachableFromRoot: nodes.filter((n) => n.reachableFromRoot).length,
      },
      nodes,
      edges: g.edges.map((e) => ({ source: e.source, target: e.target })),
    };
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out };
  }
);

server.registerTool(
  "read_doc",
  {
    title: "Read a doc",
    description: "Return the raw markdown of one doc by path or filename (e.g. 'docs/api.md' or 'AGENTS.md').",
    inputSchema: { path: z.string().describe("Doc path or filename, as shown in get_project_map") },
  },
  async ({ path }) => {
    const g = graph();
    const n = resolveNode(g, path);
    if (!n) {
      const hint = near(g, path);
      return {
        content: [{ type: "text", text:
          `No doc matched "${path}".` + (hint.length ? ` Did you mean: ${hint.join(", ")}?` : "") }],
        isError: true,
      };
    }
    return { content: [{ type: "text", text: `# ${n.id}\n\n${n.content}` }] };
  }
);

server.registerTool(
  "get_context",
  {
    title: "Get context for an entry point",
    description:
      "Given an entry doc, return everything reachable from it by following links " +
      "(directed, transitive) — i.e. the exact set of docs an agent should load to " +
      "understand that entry point, in suggested read order. Set includeContent=true " +
      "to get the concatenated markdown ready to drop into context; leave it false " +
      "for just the ordered file list (to budget tokens first).",
    inputSchema: {
      entry: z.string().describe("Entry doc path/filename, e.g. 'README.md' or 'AGENTS.md'"),
      includeContent: z.boolean().optional().describe("If true, include each doc's full markdown"),
    },
  },
  async ({ entry, includeContent = false }) => {
    const g = graph();
    const start = resolveNode(g, entry);
    if (!start) {
      const hint = near(g, entry);
      return {
        content: [{ type: "text", text:
          `No doc matched "${entry}".` + (hint.length ? ` Did you mean: ${hint.join(", ")}?` : "") }],
        isError: true,
      };
    }
    const order = reachableFrom(g, start.id);
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const totalWords = order.reduce((s, id) => s + wordCount(byId.get(id).content), 0);

    if (!includeContent) {
      const out = { entry: start.id, reachable: order, count: order.length, approxWords: totalWords };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out };
    }
    const bundle = order
      .map((id) => `\n\n===== ${id} =====\n\n${byId.get(id).content}`)
      .join("");
    return {
      content: [{ type: "text", text:
        `Context reachable from ${start.id} (${order.length} docs, ~${totalWords} words):\n${bundle}` }],
    };
  }
);

server.registerTool(
  "find_orphans",
  {
    title: "Find orphan docs",
    description: "List docs that nothing links to and that link to nothing — likely stale or lost.",
    inputSchema: {},
  },
  async () => {
    const g = graph();
    const orphans = g.nodes.filter((n) => isOrphan(g, n.id)).map((n) => n.id);
    return {
      content: [{ type: "text", text: JSON.stringify({ orphans, count: orphans.length }, null, 2) }],
      structuredContent: { orphans, count: orphans.length },
    };
  }
);

/* ---------- start ---------- */
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`mdgraph MCP server running over stdio · root: ${ROOT}`);
