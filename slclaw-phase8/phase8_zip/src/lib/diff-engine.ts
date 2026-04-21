// ============================================================
// SLC LAW — Diff Engine
// src/lib/diff-engine.ts
//
// Pure TypeScript Myers diff algorithm.
// Zero npm dependencies — runs in Cloudflare Workers isolate.
//
// Produces:
//   - Unified diff text (standard format, Telegram MarkdownV2-safe)
//   - Structured hunk objects for rendering as inline keyboard
//   - Stats: lines added/removed/changed, SHA-256 fingerprints
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface DiffResult {
  unified:       string;          // full unified diff text
  hunks:         DiffHunk[];
  stats:         DiffStats;
  beforeSha:     string;
  afterSha:      string;
  isEmpty:       boolean;         // true when before === after
}

export interface DiffHunk {
  oldStart:  number;
  oldCount:  number;
  newStart:  number;
  newCount:  number;
  lines:     DiffLine[];
  summary:   string;              // short human summary, e.g. "+3 -1"
}

export interface DiffLine {
  type:    "context" | "add" | "remove";
  content: string;
  oldNum?: number;
  newNum?: number;
}

export interface DiffStats {
  linesAdded:   number;
  linesRemoved: number;
  hunksCount:   number;
  filePath:     string;
}

// ── Entry Point ───────────────────────────────────────────────

export async function computeDiff(
  before:       string,
  after:        string,
  filePath:     string,
  contextLines  = 3
): Promise<DiffResult> {
  const [beforeSha, afterSha] = await Promise.all([
    sha256(before),
    sha256(after),
  ]);

  if (before === after) {
    return {
      unified: "", hunks: [],
      stats: { linesAdded: 0, linesRemoved: 0, hunksCount: 0, filePath },
      beforeSha, afterSha, isEmpty: true,
    };
  }

  const beforeLines = splitLines(before);
  const afterLines  = splitLines(after);
  const edits       = myersDiff(beforeLines, afterLines);
  const hunks       = buildHunks(edits, beforeLines, afterLines, contextLines);
  const unified     = renderUnified(hunks, filePath);
  const stats: DiffStats = {
    linesAdded:   hunks.reduce((s, h) => s + h.lines.filter((l) => l.type === "add").length,    0),
    linesRemoved: hunks.reduce((s, h) => s + h.lines.filter((l) => l.type === "remove").length, 0),
    hunksCount:   hunks.length,
    filePath,
  };

  return { unified, hunks, stats, beforeSha, afterSha, isEmpty: false };
}

// ── Myers Diff Algorithm ──────────────────────────────────────
// Returns an array of edit operations: { type: "="│"+"│"-", line: string }

interface Edit {
  type:    "=" | "+" | "-";
  oldIdx?: number;
  newIdx?: number;
  content: string;
}

function myersDiff(a: string[], b: string[]): Edit[] {
  const N = a.length;
  const M = b.length;
  const MAX = N + M;
  const V: number[] = new Array(2 * MAX + 2).fill(0);
  const trace: number[][] = [];

  // Forward pass: find shortest edit script length
  outer: for (let d = 0; d <= MAX; d++) {
    trace.push([...V]);
    for (let k = -d; k <= d; k += 2) {
      const ki = k + MAX;
      let x: number;
      if (k === -d || (k !== d && V[ki - 1]! < V[ki + 1]!)) {
        x = V[ki + 1]!;
      } else {
        x = V[ki - 1]! + 1;
      }
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) { x++; y++; }
      V[ki] = x;
      if (x >= N && y >= M) break outer;
    }
  }

  // Backtrack to extract edit path
  const edits: Edit[] = [];
  let x = N; let y = M;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const Vd = trace[d]!;
    const k  = x - y;
    const ki = k + MAX;
    let px: number;
    let py: number;
    if (k === -d || (k !== d && Vd[ki - 1]! < Vd[ki + 1]!)) {
      px = Vd[ki + 1]!;
      py = px - (k + 1);
    } else {
      px = Vd[ki - 1]!;
      py = px - (k - 1);
    }
    // Diagonal snake moves (equals)
    while (x > px && y > py) {
      x--; y--;
      edits.unshift({ type: "=", oldIdx: x, newIdx: y, content: a[x]! });
    }
    // Edit move
    if (d > 0) {
      if (x === px) {
        y--;
        edits.unshift({ type: "+", newIdx: y, content: b[y]! });
      } else {
        x--;
        edits.unshift({ type: "-", oldIdx: x, content: a[x]! });
      }
    }
  }
  return edits;
}

// ── Hunk Builder ──────────────────────────────────────────────

function buildHunks(
  edits:       Edit[],
  _a:          string[],
  _b:          string[],
  ctxLines:    number
): DiffHunk[] {
  // Assign line numbers
  let oldN = 1; let newN = 1;
  const lines: DiffLine[] = edits.map((e) => {
    if (e.type === "=")  { const l: DiffLine = { type: "context", content: e.content, oldNum: oldN++, newNum: newN++ }; return l; }
    if (e.type === "-")  { const l: DiffLine = { type: "remove",  content: e.content, oldNum: oldN++ }; return l; }
    /* "+" */              { const l: DiffLine = { type: "add",     content: e.content, newNum: newN++ }; return l; }
  });

  // Find changed line indices
  const changed = new Set<number>();
  lines.forEach((l, i) => { if (l.type !== "context") changed.add(i); });

  // Build hunks: group changes with context
  const hunks: DiffHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!changed.has(i)) { i++; continue; }

    const start = Math.max(0, i - ctxLines);
    let end     = i;
    while (end < lines.length && (changed.has(end) || end < i + ctxLines)) {
      if (changed.has(end)) i = end + ctxLines + 1;
      end++;
    }
    const hunkLines = lines.slice(start, Math.min(end, lines.length));

    const added   = hunkLines.filter((l) => l.type === "add").length;
    const removed = hunkLines.filter((l) => l.type === "remove").length;

    const firstOld = hunkLines.find((l) => l.oldNum)?.oldNum ?? 1;
    const firstNew = hunkLines.find((l) => l.newNum)?.newNum ?? 1;
    const oldCount = hunkLines.filter((l) => l.type !== "add").length;
    const newCount = hunkLines.filter((l) => l.type !== "remove").length;

    hunks.push({
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines:    hunkLines,
      summary:  `+${added} -${removed}`,
    });
    i = end;
  }
  return hunks;
}

// ── Unified Diff Renderer ─────────────────────────────────────

function renderUnified(hunks: DiffHunk[], filePath: string): string {
  const lines: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
  ];
  for (const h of hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
    for (const l of h.lines) {
      if (l.type === "context") lines.push(` ${l.content}`);
      if (l.type === "add")     lines.push(`+${l.content}`);
      if (l.type === "remove")  lines.push(`-${l.content}`);
    }
  }
  return lines.join("\n");
}

// ── Telegram Diff Renderer ────────────────────────────────────

/**
 * Renders a diff as a Telegram-safe code block.
 * Truncates to maxLines to stay within message limits.
 */
export function renderDiffForTelegram(
  diff:     DiffResult,
  maxLines  = 60
): string {
  if (diff.isEmpty) return "_(No changes)_";

  const { stats } = diff;
  const header = `📝 \`${stats.filePath}\`\n+${stats.linesAdded} −${stats.linesRemoved} in ${stats.hunksCount} hunk${stats.hunksCount !== 1 ? "s" : ""}`;

  const unifiedLines = diff.unified.split("\n");
  const truncated    = unifiedLines.length > maxLines;
  const shown        = unifiedLines.slice(0, maxLines).join("\n");
  const suffix       = truncated
    ? `\n… _[${unifiedLines.length - maxLines} more lines — use /diff full to see all]_`
    : "";

  return `${header}\n\n\`\`\`diff\n${shown}\n\`\`\`${suffix}`;
}

/**
 * Renders a compact one-line summary for notification messages.
 */
export function renderDiffSummary(diff: DiffResult): string {
  if (diff.isEmpty) return "No changes";
  const { stats } = diff;
  return `\`${stats.filePath}\`: +${stats.linesAdded}/${stats.linesRemoved}− across ${stats.hunksCount} hunk${stats.hunksCount !== 1 ? "s" : ""}`;
}

// ── Utilities ─────────────────────────────────────────────────

async function sha256(text: string): Promise<string> {
  const buf  = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function splitLines(text: string): string[] {
  // Preserve trailing newline behaviour
  return text.split("\n");
}
