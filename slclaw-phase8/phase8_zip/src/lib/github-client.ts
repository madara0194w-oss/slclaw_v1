// ============================================================
// SLC LAW — GitHub Client
// src/lib/github-client.ts
//
// Full GitHub REST API v3 client for Workers.
// Operations: file CRUD, branch, commit, PR, tree fetch.
// Token stored encrypted in DO storage (never in D1 plaintext).
// ============================================================

// ── Types ─────────────────────────────────────────────────────

export interface GitHubClientConfig {
  token:  string;          // Personal Access Token or fine-grained
  owner:  string;
  repo:   string;
  branch: string;
}

export interface GitHubFile {
  path:    string;
  content: string;        // decoded UTF-8 text
  sha:     string;        // blob SHA (required for updates)
  size:    number;
  encoding: string;
}

export interface GitHubTreeItem {
  path:  string;
  type:  "blob" | "tree";
  size?: number;
  sha:   string;
  url:   string;
}

export interface GitHubCommit {
  sha:     string;
  message: string;
  url:     string;
  author: { name: string; date: string };
}

export interface GitHubPR {
  number:   number;
  title:    string;
  url:      string;
  state:    string;
  head:     string;
  base:     string;
  draft:    boolean;
}

export interface PushResult {
  sha:     string;
  path:    string;
  message: string;
  url:     string;
}

export interface PRResult {
  number: number;
  title:  string;
  url:    string;
  draft:  boolean;
}

const GH_API = "https://api.github.com";
const ACCEPT = "application/vnd.github+json";
const GH_VER = "2022-11-28";

// ── Client Class ──────────────────────────────────────────────

export class GitHubClient {
  private cfg: GitHubClientConfig;

  constructor(cfg: GitHubClientConfig) {
    this.cfg = cfg;
  }

  // ── Auth headers ─────────────────────────────────────────────

  private headers(): Record<string, string> {
    return {
      "Authorization":        `Bearer ${this.cfg.token}`,
      "Accept":               ACCEPT,
      "X-GitHub-Api-Version": GH_VER,
      "Content-Type":         "application/json",
      "User-Agent":           "SLC-LAW-Bot/6.0",
    };
  }

  private async req<T>(
    method:  string,
    path:    string,
    body?:   unknown
  ): Promise<T> {
    const url = `${GH_API}${path}`;
    const res = await fetch(url, {
      method,
      headers: this.headers(),
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      let msg: string;
      try {
        const parsed = JSON.parse(errText) as { message?: string };
        msg = parsed.message ?? errText;
      } catch {
        msg = errText;
      }
      throw new GitHubError(`GitHub ${res.status}: ${msg}`, res.status);
    }

    if (res.status === 204) return {} as T;
    return res.json<T>();
  }

  // ── Repo info ─────────────────────────────────────────────────

  async getRepo(): Promise<{ default_branch: string; private: boolean; full_name: string }> {
    return this.req("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}`);
  }

  // ── File operations ───────────────────────────────────────────

  /**
   * Get a single file's content + SHA.
   * Returns null if not found (404).
   */
  async getFile(path: string, ref?: string): Promise<GitHubFile | null> {
    const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    try {
      const data = await this.req<{
        content:  string;
        encoding: string;
        sha:      string;
        size:     number;
        path:     string;
      }>("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}/contents/${encodeFilePath(path)}${qs}`);

      const content = data.encoding === "base64"
        ? decodeBase64(data.content.replace(/\n/g, ""))
        : data.content;

      return { path, content, sha: data.sha, size: data.size, encoding: data.encoding };
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Create or update a file in one commit.
   */
  async putFile(
    path:      string,
    content:   string,
    message:   string,
    sha?:      string,     // omit for create, required for update
    branch?:   string
  ): Promise<PushResult> {
    const b64Content = encodeBase64(content);
    const body: Record<string, unknown> = {
      message,
      content: b64Content,
      branch:  branch ?? this.cfg.branch,
    };
    if (sha) body.sha = sha;

    const data = await this.req<{
      content: { path: string; sha: string };
      commit:  { sha: string; html_url: string; message: string };
    }>("PUT", `/repos/${this.cfg.owner}/${this.cfg.repo}/contents/${encodeFilePath(path)}`, body);

    return {
      sha:     data.commit.sha,
      path:    data.content.path,
      message: data.commit.message,
      url:     data.commit.html_url,
    };
  }

  /**
   * Delete a file in one commit.
   */
  async deleteFile(path: string, sha: string, message: string, branch?: string): Promise<{ sha: string }> {
    const data = await this.req<{ commit: { sha: string } }>(
      "DELETE",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/contents/${encodeFilePath(path)}`,
      { message, sha, branch: branch ?? this.cfg.branch }
    );
    return { sha: data.commit.sha };
  }

  // ── Tree listing ──────────────────────────────────────────────

  /**
   * Recursively list all files in the repo (or a subtree).
   * Uses Git Trees API (single call, no pagination issues).
   */
  async listTree(
    treeSha?: string,    // omit to use HEAD of default branch
    recursive = true
  ): Promise<GitHubTreeItem[]> {
    // First resolve the SHA if not provided
    if (!treeSha) {
      const branchData = await this.req<{ commit: { sha: string } }>(
        "GET",
        `/repos/${this.cfg.owner}/${this.cfg.repo}/branches/${encodeURIComponent(this.cfg.branch)}`
      );
      treeSha = branchData.commit.sha;
    }

    const recParam = recursive ? "?recursive=1" : "";
    const data = await this.req<{ tree: GitHubTreeItem[]; truncated: boolean }>(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/trees/${treeSha}${recParam}`
    );

    return data.tree.filter((item) => item.type === "blob");
  }

  // ── Branch operations ─────────────────────────────────────────

  /**
   * Create a new branch from the current default branch HEAD.
   */
  async createBranch(branchName: string, fromBranch?: string): Promise<{ ref: string; sha: string }> {
    // Get source branch SHA
    const src = fromBranch ?? this.cfg.branch;
    const refData = await this.req<{ object: { sha: string } }>(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/ref/heads/${encodeURIComponent(src)}`
    );

    const data = await this.req<{ ref: string; object: { sha: string } }>(
      "POST",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/refs`,
      { ref: `refs/heads/${branchName}`, sha: refData.object.sha }
    );

    return { ref: data.ref, sha: data.object.sha };
  }

  /**
   * List branches.
   */
  async listBranches(): Promise<Array<{ name: string; sha: string }>> {
    const data = await this.req<Array<{ name: string; commit: { sha: string } }>>(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/branches?per_page=50`
    );
    return data.map((b) => ({ name: b.name, sha: b.commit.sha }));
  }

  // ── Pull Requests ─────────────────────────────────────────────

  async createPR(opts: {
    title:  string;
    body:   string;
    head:   string;   // source branch
    base:   string;   // target branch
    draft?: boolean;
  }): Promise<PRResult> {
    const data = await this.req<{
      number: number; title: string; html_url: string; draft: boolean;
    }>("POST", `/repos/${this.cfg.owner}/${this.cfg.repo}/pulls`, {
      title: opts.title,
      body:  opts.body,
      head:  opts.head,
      base:  opts.base,
      draft: opts.draft ?? false,
    });
    return { number: data.number, title: data.title, url: data.html_url, draft: data.draft };
  }

  async listPRs(state: "open" | "closed" | "all" = "open"): Promise<GitHubPR[]> {
    const data = await this.req<Array<{
      number: number; title: string; html_url: string;
      state: string; head: { ref: string }; base: { ref: string }; draft: boolean;
    }>>("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}/pulls?state=${state}&per_page=20`);

    return data.map((pr) => ({
      number: pr.number,
      title:  pr.title,
      url:    pr.html_url,
      state:  pr.state,
      head:   pr.head.ref,
      base:   pr.base.ref,
      draft:  pr.draft,
    }));
  }

  // ── Commits ───────────────────────────────────────────────────

  async listCommits(path?: string, perPage = 10): Promise<GitHubCommit[]> {
    const qs = path
      ? `?path=${encodeFilePath(path)}&per_page=${perPage}`
      : `?per_page=${perPage}`;

    const data = await this.req<Array<{
      sha: string;
      commit: { message: string; author: { name: string; date: string } };
      html_url: string;
    }>>("GET", `/repos/${this.cfg.owner}/${this.cfg.repo}/commits${qs}`);

    return data.map((c) => ({
      sha:     c.sha,
      message: c.commit.message.split("\n")[0] ?? "",
      url:     c.html_url,
      author:  c.commit.author,
    }));
  }

  // ── Batch push (multiple files in one commit via Git Data API) ─

  /**
   * Push multiple files atomically using the Git Data API.
   * This is the "proper" way to commit multiple files at once.
   */
  async batchPush(opts: {
    files:   Array<{ path: string; content: string }>;
    message: string;
    branch?: string;
  }): Promise<{ sha: string; url: string }> {
    const branch = opts.branch ?? this.cfg.branch;

    // 1. Get latest commit on branch
    const refData = await this.req<{ object: { sha: string } }>(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/ref/heads/${encodeURIComponent(branch)}`
    );
    const latestSha = refData.object.sha;

    // 2. Get base tree SHA
    const commitData = await this.req<{ tree: { sha: string } }>(
      "GET",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/commits/${latestSha}`
    );
    const baseTreeSha = commitData.tree.sha;

    // 3. Create blobs for each file
    const blobs = await Promise.all(opts.files.map(async (f) => {
      const blobData = await this.req<{ sha: string }>(
        "POST",
        `/repos/${this.cfg.owner}/${this.cfg.repo}/git/blobs`,
        { content: encodeBase64(f.content), encoding: "base64" }
      );
      return { path: f.path, sha: blobData.sha };
    }));

    // 4. Create new tree
    const treeData = await this.req<{ sha: string }>(
      "POST",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/trees`,
      {
        base_tree: baseTreeSha,
        tree: blobs.map((b) => ({
          path:  b.path,
          mode:  "100644",
          type:  "blob",
          sha:   b.sha,
        })),
      }
    );

    // 5. Create commit
    const newCommit = await this.req<{ sha: string; html_url: string }>(
      "POST",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/commits`,
      { message: opts.message, tree: treeData.sha, parents: [latestSha] }
    );

    // 6. Update branch ref
    await this.req(
      "PATCH",
      `/repos/${this.cfg.owner}/${this.cfg.repo}/git/refs/heads/${encodeURIComponent(branch)}`,
      { sha: newCommit.sha, force: false }
    );

    return { sha: newCommit.sha, url: newCommit.html_url };
  }
}

// ── Error class ───────────────────────────────────────────────

export class GitHubError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "GitHubError";
  }
}

// ── Utilities ─────────────────────────────────────────────────

function encodeFilePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function encodeBase64(str: string): string {
  // Workers-compatible base64 encoding
  const bytes  = new TextEncoder().encode(str);
  let binary   = "";
  const chunk  = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64(b64: string): string {
  try {
    const binary = atob(b64);
    const bytes  = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return b64; // fallback: return raw
  }
}
