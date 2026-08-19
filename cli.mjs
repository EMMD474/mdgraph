#!/usr/bin/env node
/**
 * mdgraph — one command, three jobs.
 *
 *   mdgraph scan [dir] [--out file.json]   emit the graph as JSON
 *   mdgraph view [dir] [--port 4173]       serve the interactive graph in a browser
 *   mdgraph mcp  [dir]                      run the MCP server (stdio) for agents
 *
 * dir defaults to the current directory.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { buildGraph } from "./scan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version;

/* ---- tiny arg parser: positional dir + --flags ---- */
function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { flags[key] = next; i++; }
      else flags[key] = true;
    } else positional.push(a);
  }
  return { dir: positional[0] || process.cwd(), flags };
}

const HELP = `mdgraph ${VERSION} — markdown doc-graph builder, visualizer & MCP index

Usage:
  mdgraph scan [dir] [--out graph.json]   Build the graph, print JSON (or write --out)
  mdgraph view [dir] [--port 4173]        Serve the interactive graph in your browser
  mdgraph mcp  [dir]                       Run the MCP server over stdio (for Claude etc.)

dir defaults to the current directory.

Examples:
  npx mdgraph scan .
  npx mdgraph view ./my-repo
  npx mdgraph scan . --out graph.json`;

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open"
            : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch { /* print URL anyway */ }
}

/* ---- commands ---- */
function cmdScan(dir, flags) {
  const graph = buildGraph(dir);
  const json = JSON.stringify(graph, null, 2);
  if (flags.out) {
    writeFileSync(flags.out, json);
    const orphans = graph.nodes.filter((n) => !graph.edges.some((e) => e.source === n.id || e.target === n.id)).length;
    console.error(`scanned ${graph.nodes.length} files, ${graph.edges.length} links, ${orphans} orphans -> ${flags.out}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

function cmdView(dir, flags) {
  const port = Number(flags.port) || 4173;
  const viewerHtml = readFileSync(join(HERE, "viewer.html"), "utf8");

  const server = createServer((req, res) => {
    if (req.url === "/graph.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(buildGraph(dir)));
      return;
    }
    // inject freshly-scanned data as a global, then serve the viewer
    const graph = buildGraph(dir);
    const inject = `<script>window.__GRAPH__ = ${JSON.stringify(graph)};</script>\n`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(inject + viewerHtml);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${port} is already in use. Try:  mdgraph view ${dir} --port ${port + 1}`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(port, () => {
    const url = `http://localhost:${port}`;
    console.error(`mdgraph view · serving ${dir}\n${url}  (Ctrl-C to stop)`);
    openBrowser(url);
  });
}

function cmdMcp(dir) {
  // hand off to the MCP server, passing the target dir through
  const child = spawn("node", [join(HERE, "mcp-server.mjs"), dir], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
}

/* ---- dispatch ---- */
const [, , sub, ...rest] = process.argv;
const { dir, flags } = parseArgs(rest);

switch (sub) {
  case "scan": cmdScan(dir, flags); break;
  case "view": cmdView(dir, flags); break;
  case "mcp":  cmdMcp(dir); break;
  case "-v": case "--version": console.log(VERSION); break;
  case undefined: case "-h": case "--help": console.log(HELP); break;
  default:
    console.error(`unknown command: ${sub}\n`);
    console.log(HELP);
    process.exit(1);
}
