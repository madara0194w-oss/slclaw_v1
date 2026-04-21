// ============================================================
// SLC LAW — Phase 6 Gateway Additions
// src/index.phase6-additions.ts
//
// Paste these command cases into the handleCommand() switch
// in index.ts (after /compact, before default: return false).
//
// New commands:
//   /edit <r2_key>          — open file in workspace editor
//   /save [commit msg]      — save + diff current editor file
//   /diff [full]            — show diff of unsaved changes
//   /close                  — close editor
//   /push <r2_key> [branch] — push file to GitHub
//   /pr <head> <title>      — create pull request
//   /git config             — show GitHub config
//   /git branches           — list branches
//   /git prs                — list open PRs
//   /git log                — commit log
//   /git new-branch <name>  — create branch
// ============================================================

// ── Paste target: inside handleCommand() switch ────────────────

export const PHASE6_COMMANDS: Record<string, string> = {
  "/edit":  "Open file in editor. Usage: /edit <r2_key>",
  "/save":  "Save current editor file and show diff. Usage: /save [commit message]",
  "/diff":  "Show diff of unsaved changes. Usage: /diff [full]",
  "/close": "Close editor (discard unsaved edits).",
  "/push":  "Push file to GitHub. Usage: /push <r2_key> [branch]",
  "/pr":    "Create GitHub PR. Usage: /pr <head-branch> <title>",
  "/git":   "GitHub commands. Usage: /git config|branches|prs|log|new-branch <name>",
};

// ── Command handler additions (TypeScript, to paste into handleCommand) ──

export const PHASE6_COMMAND_HANDLERS = `
    case "/edit": {
      const r2Key = args.join(" ").trim();
      if (!r2Key) { await tg(env, chatId, "Usage: /edit <r2_key>"); return true; }
      // Dispatch to agent loop which will call editor_open
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`editor_open \${r2Key}\`, contentType: "text" }),
      });
      return true;
    }

    case "/save": {
      const commitMsg = args.join(" ").trim() || undefined;
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`editor_save\${commitMsg ? \` "\${commitMsg}"\` : ""}\`, contentType: "text" }),
      });
      return true;
    }

    case "/diff": {
      const full = args[0] === "full";
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`editor_diff\${full ? " full" : ""}\`, contentType: "text" }),
      });
      return true;
    }

    case "/close": {
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: "editor_close", contentType: "text" }),
      });
      return true;
    }

    case "/push": {
      const r2Key = args[0] ?? "";
      const branch = args[1];
      if (!r2Key) { await tg(env, chatId, "Usage: /push <r2_key> [branch]"); return true; }
      const text = branch ? \`github_push \${r2Key} branch:\${branch}\` : \`github_push \${r2Key}\`;
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text, contentType: "text" }),
      });
      return true;
    }

    case "/pr": {
      const head  = args[0] ?? "";
      const title = args.slice(1).join(" ").trim();
      if (!head || !title) { await tg(env, chatId, "Usage: /pr <head-branch> <title>"); return true; }
      await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`github_pr_create head:\${head} title:"\${title}"\`, contentType: "text" }),
      });
      return true;
    }

    case "/git": {
      const sub = args[0];
      if (!sub) { await tg(env, chatId, "*GitHub Commands:*\\n/git config — show config\\n/git branches — list branches\\n/git prs — list open PRs\\n/git log — commit log\\n/git new-branch <name> — create branch"); return true; }

      if (sub === "config") {
        const row = await env.DB.prepare("SELECT owner,repo,default_branch,token_hint,base_path FROM github_configs WHERE chat_id=?").bind(chatId).first<{owner:string;repo:string;default_branch:string;token_hint:string;base_path:string}>();
        if (!row) { await tg(env, chatId, "GitHub not configured. Use CodeClaw to run github_config."); return true; }
        await tg(env, chatId, \`*GitHub Config*\\nRepo: \${row.owner}/\${row.repo}\\nBranch: \${row.default_branch}\\nBase path: \${row.base_path||"(root)"}\\nToken: …\${row.token_hint}\`);
        return true;
      }

      if (sub === "branches") {
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: "github_branch_list", contentType: "text" }),
        });
        return true;
      }

      if (sub === "prs") {
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: "github_pr_list", contentType: "text" }),
        });
        return true;
      }

      if (sub === "log") {
        const rows = await env.DB.prepare("SELECT sha, branch, message, pushed_at FROM github_commits WHERE chat_id=? ORDER BY pushed_at DESC LIMIT 10").bind(chatId).all<{sha:string;branch:string;message:string;pushed_at:string}>();
        const log  = (rows.results??[]).map(r => \`• \\\`\${r.sha.slice(0,8)}\\\` [\${r.branch}] \${r.message.slice(0,60)}\`).join("\\n");
        await tg(env, chatId, log ? \`*Recent Commits:*\\n\\n\${log}\` : "No commits yet.");
        return true;
      }

      if (sub === "new-branch") {
        const name = args.slice(1).join("-");
        if (!name) { await tg(env, chatId, "Usage: /git new-branch <name>"); return true; }
        await env.SESSION_DO.get(env.SESSION_DO.idFromName(chatId)).fetch("https://session/message", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ updateId: Date.now(), chatId, messageId: 0, fromUserId: "0", fromUsername: "", text: \`github_branch_create \${name}\`, contentType: "text" }),
        });
        return true;
      }

      await tg(env, chatId, "Unknown git subcommand. Use /git for help.");
      return true;
    }
`;
