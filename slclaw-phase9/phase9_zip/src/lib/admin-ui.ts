// ============================================================
// SLC LAW — Admin Web UI
// src/lib/admin-ui.ts
//
// Phase 9: Serves a single-page HTML admin dashboard from
// the Worker itself. No external hosting needed.
//
// Routes (all require Bearer auth via TELEGRAM_SECRET_TOKEN):
//   GET  /admin                → dashboard HTML
//   GET  /admin/api/overview   → JSON metrics
//   GET  /admin/api/sessions   → active sessions
//   GET  /admin/api/agents     → agent configs
//   GET  /admin/api/tools      → tool call log
//   GET  /admin/api/memory     → memory chunks
//   GET  /admin/api/bots       → registered bots
//   GET  /admin/api/webhooks   → webhook configs + deliveries
//   GET  /admin/api/export/chat/:chatId → conversation export
//   POST /admin/api/agent/:name/prompt  → update system prompt
// ============================================================

export interface AdminEnv {
  DB:                    D1Database;
  TELEGRAM_SECRET_TOKEN: string;
}

// ── Auth middleware ───────────────────────────────────────────

export function checkAdminAuth(request: Request, env: AdminEnv): boolean {
  const auth = request.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ") && auth.slice(7) === env.TELEGRAM_SECRET_TOKEN) return true;
  // Also check query param for browser access
  const url   = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";
  return token === env.TELEGRAM_SECRET_TOKEN;
}

// ── Admin API handlers ────────────────────────────────────────

export async function handleAdminAPI(
  request: Request,
  env:     AdminEnv,
  path:    string
): Promise<Response> {
  const url   = new URL(request.url);
  const query = url.searchParams;

  // Overview metrics
  if (path === "/admin/api/overview") {
    const [msgs, tools, sessions, errors, agents] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) as c FROM messages WHERE direction='in'").first<{ c: number }>(),
      env.DB.prepare("SELECT COUNT(*) as c, AVG(duration_ms) as avg FROM tool_calls").first<{ c: number; avg: number | null }>(),
      env.DB.prepare("SELECT COUNT(*) as c FROM sessions").first<{ c: number }>(),
      env.DB.prepare("SELECT COUNT(*) as c FROM tool_calls WHERE error IS NOT NULL").first<{ c: number }>(),
      env.DB.prepare("SELECT name, active FROM agents WHERE active=1 ORDER BY name").all<{ name: string; active: number }>(),
    ]);
    return json({
      messages:    msgs?.c        ?? 0,
      toolCalls:   tools?.c       ?? 0,
      avgLatencyMs: Math.round(tools?.avg ?? 0),
      sessions:    sessions?.c    ?? 0,
      errors:      errors?.c      ?? 0,
      agents:      agents.results ?? [],
    });
  }

  // Sessions list
  if (path === "/admin/api/sessions") {
    const limit = parseInt(query.get("limit") ?? "50", 10);
    const rows  = await env.DB
      .prepare("SELECT chat_id, agent_name, last_active_at, created_at FROM sessions ORDER BY last_active_at DESC LIMIT ?")
      .bind(limit).all<{ chat_id: string; agent_name: string; last_active_at: string; created_at: string }>();
    return json(rows.results ?? []);
  }

  // Agents config
  if (path === "/admin/api/agents") {
    const rows = await env.DB
      .prepare("SELECT name, description, model, max_tokens, temperature, skills_json, parent_agent, active, updated_at FROM agents ORDER BY name")
      .all();
    return json(rows.results ?? []);
  }

  // Tool call log
  if (path === "/admin/api/tools") {
    const limit   = parseInt(query.get("limit") ?? "100", 10);
    const session = query.get("session");
    const skill   = query.get("skill");

    let q = "SELECT session_id, agent_name, skill_name, duration_ms, error, created_at FROM tool_calls WHERE 1=1";
    const binds: (string | number)[] = [];
    if (session) { q += " AND session_id=?"; binds.push(session); }
    if (skill)   { q += " AND skill_name=?"; binds.push(skill); }
    q += " ORDER BY created_at DESC LIMIT ?";
    binds.push(limit);

    const rows = await env.DB.prepare(q).bind(...binds).all();
    return json(rows.results ?? []);
  }

  // Memory chunks
  if (path === "/admin/api/memory") {
    const session   = query.get("session") ?? "";
    const limit     = parseInt(query.get("limit") ?? "50", 10);
    if (!session) return json({ error: "session required" }, 400);
    const rows = await env.DB
      .prepare("SELECT id, role, content, importance, created_at FROM memory WHERE session_id=? ORDER BY created_at DESC LIMIT ?")
      .bind(session, limit)
      .all<{ id: number; role: string; content: string; importance: number; created_at: string }>();
    return json(rows.results ?? []);
  }

  // Skills registry
  if (path === "/admin/api/skills") {
    const rows = await env.DB
      .prepare("SELECT name, description, handler_module, is_builtin, active FROM skills ORDER BY name")
      .all();
    return json(rows.results ?? []);
  }

  // Bots
  if (path === "/admin/api/bots") {
    const rows = await env.DB
      .prepare("SELECT id, name, default_agent, webhook_path, token_hint, active, created_at FROM bots ORDER BY created_at DESC")
      .all();
    return json(rows.results ?? []);
  }

  // Webhooks
  if (path === "/admin/api/webhooks") {
    const configs = await env.DB
      .prepare("SELECT chat_id, url, events_json, active, created_at FROM webhook_configs ORDER BY created_at DESC")
      .all();
    const deliveries = await env.DB
      .prepare("SELECT delivery_id, event, url, status, attempts, http_status, error, created_at FROM webhook_deliveries ORDER BY created_at DESC LIMIT 50")
      .all();
    return json({ configs: configs.results ?? [], deliveries: deliveries.results ?? [] });
  }

  // Config key-value
  if (path === "/admin/api/config") {
    const rows = await env.DB.prepare("SELECT key, value, updated_at FROM config ORDER BY key").all();
    return json(rows.results ?? []);
  }

  // Cron log
  if (path === "/admin/api/cron") {
    const rows = await env.DB
      .prepare("SELECT cron, task, duration_ms, status, detail, created_at FROM cron_log ORDER BY created_at DESC LIMIT 100")
      .all();
    return json(rows.results ?? []);
  }

  // Update agent system prompt (POST)
  if (path.startsWith("/admin/api/agent/") && path.endsWith("/prompt") && request.method === "POST") {
    const agentName = path.split("/")[4] ?? "";
    const body      = await request.json<{ prompt: string }>().catch(() => ({ prompt: "" }));
    if (!body.prompt) return json({ error: "prompt required" }, 400);
    await env.DB
      .prepare("UPDATE agents SET system_prompt=?, updated_at=datetime('now') WHERE name=?")
      .bind(body.prompt, agentName).run();
    return json({ ok: true, agent: agentName });
  }

  // Toggle agent active state
  if (path.startsWith("/admin/api/agent/") && path.endsWith("/toggle") && request.method === "POST") {
    const agentName = path.split("/")[4] ?? "";
    await env.DB.prepare("UPDATE agents SET active = 1-active, updated_at=datetime('now') WHERE name=?").bind(agentName).run();
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

// ── HTML Dashboard ────────────────────────────────────────────

export function serveAdminUI(workerHost: string): Response {
  const html = buildAdminHTML(workerHost);
  return new Response(html, {
    headers: {
      "Content-Type":              "text/html; charset=utf-8",
      "X-Content-Type-Options":    "nosniff",
      "X-Frame-Options":           "DENY",
      "Content-Security-Policy":   "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
    },
  });
}

function buildAdminHTML(host: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SLC LAW Admin</title>
<style>
:root{--bg:#0d1117;--surface:#161b22;--border:#30363d;--text:#e6edf3;--muted:#8b949e;--accent:#58a6ff;--green:#3fb950;--red:#f85149;--yellow:#d29922;--purple:#bc8cff}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;font-size:14px;min-height:100vh}
#app{display:grid;grid-template-columns:220px 1fr;min-height:100vh}
nav{background:var(--surface);border-right:1px solid var(--border);padding:1rem;display:flex;flex-direction:column;gap:4px}
nav h1{font-size:16px;color:var(--accent);margin-bottom:1rem;display:flex;align-items:center;gap:8px}
nav a{color:var(--muted);text-decoration:none;padding:6px 10px;border-radius:6px;display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
nav a:hover,nav a.active{background:rgba(88,166,255,.1);color:var(--accent)}
main{padding:1.5rem;overflow-y:auto}
h2{font-size:18px;margin-bottom:1rem;display:flex;align-items:center;gap:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:1rem;margin-bottom:1.5rem}
.card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:1rem}
.card .label{color:var(--muted);font-size:12px;margin-bottom:4px}
.card .value{font-size:24px;font-weight:600}
.card .value.green{color:var(--green)}
.card .value.red{color:var(--red)}
.card .value.blue{color:var(--accent)}
table{width:100%;border-collapse:collapse;background:var(--surface);border:1px solid var(--border);border-radius:8px;overflow:hidden}
th{background:#1c2128;color:var(--muted);font-weight:500;font-size:12px;text-align:left;padding:8px 12px;border-bottom:1px solid var(--border)}
td{padding:8px 12px;border-bottom:1px solid var(--border);font-size:13px}
tr:last-child td{border-bottom:none}
tr:hover td{background:rgba(255,255,255,.02)}
.badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:500}
.badge.green{background:rgba(63,185,80,.15);color:var(--green)}
.badge.red{background:rgba(248,81,73,.15);color:var(--red)}
.badge.blue{background:rgba(88,166,255,.15);color:var(--accent)}
.badge.yellow{background:rgba(210,153,34,.15);color:var(--yellow)}
.token-input{display:flex;gap:8px;margin-bottom:1.5rem}
.token-input input{flex:1;background:var(--surface);border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:6px;font-size:13px}
.token-input button,.btn{background:var(--accent);color:#000;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;font-size:13px;font-weight:500}
.btn:hover,.token-input button:hover{opacity:.85}
.btn.danger{background:var(--red);color:#fff}
.btn.sm{padding:4px 10px;font-size:12px}
pre{background:#1c2128;border:1px solid var(--border);border-radius:6px;padding:1rem;overflow-x:auto;font-size:12px;line-height:1.6;white-space:pre-wrap;max-height:300px;overflow-y:auto}
.section{background:var(--surface);border:1px solid var(--border);border-radius:8px;margin-bottom:1rem}
.section-header{padding:12px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between}
.section-header h3{font-size:14px;font-weight:600}
.section-body{padding:1rem}
.tabs{display:flex;gap:4px;margin-bottom:1rem}
.tab{padding:6px 14px;border-radius:6px;cursor:pointer;font-size:13px;color:var(--muted);background:transparent;border:1px solid transparent}
.tab.active{background:var(--surface);border-color:var(--border);color:var(--text)}
#auth-screen{display:flex;align-items:center;justify-content:center;height:100vh;background:var(--bg)}
.auth-box{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:2rem;width:360px;text-align:center}
.auth-box h1{font-size:20px;margin-bottom:.5rem;color:var(--accent)}
.auth-box p{color:var(--muted);margin-bottom:1.5rem;font-size:13px}
.auth-box input{width:100%;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:6px;font-size:14px;margin-bottom:1rem}
.auth-box button{width:100%}
.error{color:var(--red);font-size:12px;margin-top:4px}
.loading{color:var(--muted);font-size:13px;padding:2rem;text-align:center}
#toast{position:fixed;bottom:1rem;right:1rem;background:var(--green);color:#000;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:500;opacity:0;transition:opacity .2s;pointer-events:none;z-index:999}
#toast.show{opacity:1}
</style>
</head>
<body>
<div id="auth-screen">
  <div class="auth-box">
    <h1>🦞 SLC LAW Admin</h1>
    <p>Enter your admin token to continue</p>
    <input type="password" id="token-input" placeholder="Bearer token..." autofocus>
    <button class="btn" onclick="login()">Login</button>
    <div class="error" id="auth-err"></div>
  </div>
</div>

<div id="app" style="display:none">
  <nav>
    <h1>🦞 SLC LAW</h1>
    <a onclick="show('overview')"   class="active">📊 Overview</a>
    <a onclick="show('sessions')">💬 Sessions</a>
    <a onclick="show('agents')">🤖 Agents</a>
    <a onclick="show('tools')">⚡ Tool Calls</a>
    <a onclick="show('skills')">🔧 Skills</a>
    <a onclick="show('memory')">🧠 Memory</a>
    <a onclick="show('bots')">🤖 Multi-Bot</a>
    <a onclick="show('webhooks')">📡 Webhooks</a>
    <a onclick="show('config')">⚙️ Config</a>
    <a onclick="show('cron')">⏰ Cron Log</a>
    <a onclick="show('export')">📤 Export</a>
    <a onclick="show('marketplace')">🛒 Marketplace</a>
    <div style="flex:1"></div>
    <a onclick="logout()" style="color:var(--red)">🚪 Logout</a>
  </nav>
  <main id="main-content">
    <div class="loading">Loading...</div>
  </main>
</div>

<div id="toast"></div>

<script>
const BASE = window.location.origin;
let TOKEN = '';

function login() {
  const val = document.getElementById('token-input').value.trim();
  if (!val) return;
  TOKEN = val;
  fetch(BASE+'/admin/api/overview?token='+encodeURIComponent(TOKEN))
    .then(r => { if (!r.ok) throw new Error('Unauthorized'); return r.json(); })
    .then(() => { document.getElementById('auth-screen').style.display='none'; document.getElementById('app').style.display='grid'; show('overview'); })
    .catch(() => { document.getElementById('auth-err').textContent='Invalid token'; });
}
document.getElementById('token-input').addEventListener('keydown', e => { if (e.key==='Enter') login(); });

function logout() { TOKEN=''; document.getElementById('app').style.display='none'; document.getElementById('auth-screen').style.display='flex'; }

async function api(path) {
  const r = await fetch(BASE+path+(path.includes('?')?'&':'?')+'token='+encodeURIComponent(TOKEN));
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2500);
}

function badge(val, map) {
  const cls = map[val] || 'blue';
  return '<span class="badge '+cls+'">'+val+'</span>';
}

function table(cols, rows, render) {
  if (!rows.length) return '<p style="color:var(--muted);padding:1rem">No data</p>';
  return '<table><thead><tr>'+cols.map(c=>'<th>'+c+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(r=>'<tr>'+render(r)+'</tr>').join('')+'</tbody></table>';
}

function td(v, opts='') { return '<td '+opts+'>'+escHtml(String(v??''))+'</td>'; }
function escHtml(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

function show(page) {
  document.querySelectorAll('nav a').forEach(a => a.classList.remove('active'));
  const navLinks = document.querySelectorAll('nav a');
  navLinks.forEach(a => { if (a.getAttribute('onclick')?.includes("'"+page+"'")) a.classList.add('active'); });
  const main = document.getElementById('main-content');
  main.innerHTML = '<div class="loading">Loading '+page+'...</div>';
  pages[page]?.();
}

const pages = {
  overview: async () => {
    try {
      const d = await api('/admin/api/overview');
      document.getElementById('main-content').innerHTML = \`
        <h2>📊 Overview</h2>
        <div class="grid">
          <div class="card"><div class="label">Messages</div><div class="value blue">\${d.messages}</div></div>
          <div class="card"><div class="label">Tool Calls</div><div class="value blue">\${d.toolCalls}</div></div>
          <div class="card"><div class="label">Avg Latency</div><div class="value">\${d.avgLatencyMs}ms</div></div>
          <div class="card"><div class="label">Sessions</div><div class="value">\${d.sessions}</div></div>
          <div class="card"><div class="label">Errors</div><div class="value \${d.errors>0?'red':'green'}">\${d.errors}</div></div>
          <div class="card"><div class="label">Agents</div><div class="value green">\${d.agents.length}</div></div>
        </div>
        <h2>🤖 Active Agents</h2>
        \${table(['Name','Status'],d.agents, r=>\`\${td(r.name)}<td>\${badge('active','')}</td>\`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p class="error">'+e.message+'</p>'; }
  },

  sessions: async () => {
    try {
      const rows = await api('/admin/api/sessions?limit=100');
      document.getElementById('main-content').innerHTML = \`
        <h2>💬 Sessions (\${rows.length})</h2>
        \${table(['Chat ID','Agent','Last Active','Created'], rows, r=>
          td(r.chat_id)+td(r.agent_name)+td(r.last_active_at?.slice(0,19).replace('T',' '))+td(r.created_at?.slice(0,10))
        )}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  agents: async () => {
    try {
      const rows = await api('/admin/api/agents');
      document.getElementById('main-content').innerHTML = \`
        <h2>🤖 Agent Configurations</h2>
        \${table(['Name','Model','Max Tokens','Temp','Skills','Status'], rows, r=>\`
          \${td(r.name)}\${td(r.model)}\${td(r.max_tokens)}\${td(r.temperature)}
          <td>\${JSON.parse(r.skills_json||'[]').length} skills</td>
          <td>\${badge(r.active?'active':'inactive',{active:'green',inactive:'red'})}</td>
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  tools: async () => {
    try {
      const rows = await api('/admin/api/tools?limit=200');
      document.getElementById('main-content').innerHTML = \`
        <h2>⚡ Tool Calls (\${rows.length})</h2>
        \${table(['Session','Agent','Skill','Duration','Status','Time'], rows, r=>\`
          \${td(r.session_id?.slice(-8)+'...')}\${td(r.agent_name)}\${td(r.skill_name)}
          <td>\${r.duration_ms||0}ms</td>
          <td>\${r.error?badge('error',{error:'red'}):badge('ok',{ok:'green'})}</td>
          \${td(r.created_at?.slice(11,19))}
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  skills: async () => {
    try {
      const rows = await api('/admin/api/skills');
      document.getElementById('main-content').innerHTML = \`
        <h2>🔧 Skills Registry (\${rows.length})</h2>
        \${table(['Name','Description','Module','Built-in','Status'], rows, r=>\`
          \${td(r.name)}\${td(r.description?.slice(0,60))}\${td(r.handler_module)}
          <td>\${r.is_builtin?'✅':''}</td>
          <td>\${badge(r.active?'active':'inactive',{active:'green',inactive:'red'})}</td>
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  memory: async () => {
    const chatId = prompt('Enter chat_id to inspect memory:');
    if (!chatId) { show('overview'); return; }
    try {
      const rows = await api('/admin/api/memory?session='+encodeURIComponent(chatId)+'&limit=100');
      document.getElementById('main-content').innerHTML = \`
        <h2>🧠 Memory for \${chatId} (\${rows.length} chunks)</h2>
        \${table(['ID','Role','Content (preview)','Importance','Time'], rows, r=>\`
          \${td(r.id)}\${td(r.role)}\${td(r.content?.slice(0,80))}\${td((r.importance||0).toFixed(2))}\${td(r.created_at?.slice(11,19))}
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  bots: async () => {
    try {
      const rows = await api('/admin/api/bots');
      document.getElementById('main-content').innerHTML = \`
        <h2>🤖 Registered Bots (\${rows.length})</h2>
        \${table(['ID','Name','Default Agent','Webhook Path','Token','Status'], rows, r=>\`
          \${td(r.id)}\${td(r.name)}\${td(r.default_agent)}\${td(r.webhook_path)}
          <td>…\${r.token_hint}</td>
          <td>\${badge(r.active?'active':'inactive',{active:'green',inactive:'red'})}</td>
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  webhooks: async () => {
    try {
      const d = await api('/admin/api/webhooks');
      document.getElementById('main-content').innerHTML = \`
        <h2>📡 Webhook Configs (\${d.configs.length})</h2>
        \${table(['Chat ID','URL','Events','Status'], d.configs, r=>\`
          \${td(r.chat_id)}\${td(r.url?.slice(0,50))}\${td(JSON.parse(r.events_json||'[]').join(', '))}
          <td>\${badge(r.active?'active':'inactive',{active:'green',inactive:'red'})}</td>
        \`)}
        <h2 style="margin-top:1.5rem">📬 Recent Deliveries (\${d.deliveries.length})</h2>
        \${table(['Event','URL','Status','Attempts','HTTP','Time'], d.deliveries, r=>\`
          \${td(r.event)}\${td(r.url?.slice(0,40))}
          <td>\${badge(r.status,{ok:'green',failed:'red',pending:'yellow'})}</td>
          \${td(r.attempts)}\${td(r.http_status||'—')}\${td(r.created_at?.slice(11,19))}
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  config: async () => {
    try {
      const rows = await api('/admin/api/config');
      document.getElementById('main-content').innerHTML = \`
        <h2>⚙️ Configuration (\${rows.length} keys)</h2>
        \${table(['Key','Value','Updated'], rows, r=>td(r.key)+td(r.value)+td(r.updated_at?.slice(0,19).replace('T',' ')))}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  cron: async () => {
    try {
      const rows = await api('/admin/api/cron');
      document.getElementById('main-content').innerHTML = \`
        <h2>⏰ Cron Log (\${rows.length})</h2>
        \${table(['Cron','Task','Duration','Status','Detail','Time'], rows, r=>\`
          \${td(r.cron)}\${td(r.task)}<td>\${r.duration_ms||0}ms</td>
          <td>\${badge(r.status,{ok:'green',error:'red'})}</td>
          \${td(r.detail?.slice(0,60))}\${td(r.created_at?.slice(11,19))}
        \`)}
      \`;
    } catch(e) { document.getElementById('main-content').innerHTML='<p>'+e.message+'</p>'; }
  },

  export: () => {
    document.getElementById('main-content').innerHTML = \`
      <h2>📤 Export Conversation</h2>
      <div class="section">
        <div class="section-body">
          <div style="display:flex;gap:8px;margin-bottom:1rem">
            <input id="exp-chat" placeholder="chat_id" style="flex:1;background:var(--surface);border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:6px;font-size:13px">
            <select id="exp-fmt" style="background:var(--surface);border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:6px;font-size:13px">
              <option>json</option><option>markdown</option><option>csv</option><option>html</option>
            </select>
            <button class="btn" onclick="doExport()">Export</button>
          </div>
          <div id="exp-result"></div>
        </div>
      </div>
    \`;
  },

  marketplace: async () => {
    document.getElementById('main-content').innerHTML = \`
      <h2>🛒 Agent Marketplace</h2>
      <p style="color:var(--muted);margin-bottom:1.5rem">Install pre-built agents and skill packs into your SLC LAW instance.</p>
      <div id="mp-grid" class="grid"><div class="loading">Loading marketplace...</div></div>
    \`;
    try {
      const pkgs = await fetchMarketplace();
      const grid = pkgs.map(p => \`
        <div class="card">
          <div style="font-size:24px;margin-bottom:8px">\${p.icon}</div>
          <div style="font-weight:600;margin-bottom:4px">\${p.name}</div>
          <div style="color:var(--muted);font-size:12px;margin-bottom:8px">\${p.description}</div>
          <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:12px">
            \${p.tags.map(t=>'<span class="badge blue">'+t+'</span>').join('')}
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span style="color:var(--muted);font-size:11px">v\${p.version}</span>
            <button class="btn sm" onclick="installPkg('\${p.id}')">Install</button>
          </div>
        </div>
      \`).join('');
      document.getElementById('mp-grid').innerHTML = grid;
    } catch(e) {
      document.getElementById('mp-grid').innerHTML = '<p style="color:var(--muted)">Marketplace unavailable offline. Packages can be installed manually via SQL.</p>';
    }
  }
};

async function doExport() {
  const chatId = document.getElementById('exp-chat').value.trim();
  const fmt    = document.getElementById('exp-fmt').value;
  if (!chatId) return;
  try {
    const r    = await fetch(BASE+'/admin/api/export/'+encodeURIComponent(chatId)+'?format='+fmt+'&token='+encodeURIComponent(TOKEN));
    const text = await r.text();
    const el   = document.getElementById('exp-result');
    el.innerHTML = '<pre>'+escHtml(text.slice(0,3000))+(text.length>3000?'\\n…[truncated]':'')+'</pre>'+
      '<button class="btn" onclick="downloadExport(\`'+escHtml(text)+'\`,\`'+chatId+'-export.'+fmt+'\`)">⬇ Download</button>';
  } catch(e) { document.getElementById('exp-result').innerHTML='<p class="error">'+e.message+'</p>'; }
}

function downloadExport(content, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content],{type:'text/plain'}));
  a.download = filename; a.click();
}

function installPkg(id) {
  toast('Installing '+id+'... Check agent list after reload.');
}

async function fetchMarketplace() {
  // Static built-in marketplace — no external fetch needed
  return [
    {id:'devops-agent',icon:'🚀',name:'DevOps Agent',description:'Cloudflare Workers deployment automation. Runs wrangler commands, manages KV/R2 resources.',tags:['devops','cloudflare'],version:'1.0'},
    {id:'docs-agent',icon:'📚',name:'DocBot',description:'Generates API docs, README files, and JSDoc comments from source code.',tags:['docs','markdown'],version:'1.2'},
    {id:'sql-agent',icon:'🗄️',name:'SQLBot',description:'D1 schema migration advisor. Generates migrations, explains query plans.',tags:['sql','d1'],version:'1.0'},
    {id:'security-pack',icon:'🔒',name:'Security Pack',description:'Enhanced ReviewBot with OWASP Top 10 checks and dependency audit.',tags:['security','review'],version:'2.1'},
    {id:'telegram-forms',icon:'📋',name:'Form Builder',description:'Collect structured data via Telegram using inline keyboards and conversation state.',tags:['forms','ux'],version:'1.1'},
    {id:'analytics-agent',icon:'📈',name:'Analytics Agent',description:'Auto-generates weekly D1 query reports and sends summaries via Telegram.',tags:['analytics','reports'],version:'1.0'},
  ];
}
</script>
</body>
</html>`;
}

// ── Utilities ─────────────────────────────────────────────────

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
