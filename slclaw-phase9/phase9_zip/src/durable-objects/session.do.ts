// ============================================================
// SLC LAW — Session Durable Object (Phase 4)
// src/durable-objects/session.do.ts
//
// Phase 4: multi-agent router + coding flows + /flow command
// ============================================================

import { ContextBuilder, ContextBuilderEnv, TokenBudget } from "../lib/context-builder";
import { MemoryManager, MemoryChunkInput }   from "../lib/memory-manager";
import { AgentDefinition }                    from "../lib/agents-parser";
import {
  runCodingFlow, runSubAgent, logRoutingEvent,
  isCodingFlowRequest, parseFlowCommand, RouterEnv,
} from "../lib/multi-agent-router";
import { executeSkill as registrySkill }      from "../skills/registry";

// ── Env ───────────────────────────────────────────────────────
export interface Env {
  DB: D1Database; R2: R2Bucket; MEDIA: R2Bucket;
  SESSION_DO: DurableObjectNamespace; AGENT_DO: DurableObjectNamespace;
  TELEGRAM_BOT_TOKEN: string; TELEGRAM_SECRET_TOKEN: string;
  ANTHROPIC_API_KEY: string; ANTHROPIC_MODEL: string;
  TELEGRAM_API_URL: string; MAX_TOKENS: string;
  AGENT_DEFAULT: string; WORKSPACE_PREFIX: string;
  MEMORY_CHUNK_LIMIT: string; ENVIRONMENT: string;
  BROWSER?: { fetch: (r: Request | string, o?: RequestInit) => Promise<Response> };
}

// ── Types ─────────────────────────────────────────────────────
export interface SessionState {
  chatId: string; agentName: string;
  userId?: string; username?: string;
  contextWindow: ContextMessage[]; meta: Record<string, unknown>;
  lastActiveAt: number; createdAt: number;
}
export interface ContextMessage { role: "user"|"assistant"|"system"; content: string; timestamp: number; }
export interface IncomingMessage {
  updateId: number; chatId: string; messageId: number;
  fromUserId?: string; fromUsername?: string; text?: string;
  contentType: "text"|"photo"|"document"|"voice";
  mediaFileId?: string; caption?: string;
}
interface AnthropicEvent {
  type: string; index?: number;
  content_block?: { type: string; id: string; name: string };
  delta?: { type: string; text?: string; partial_json?: string; stop_reason?: string };
}
interface AnthropicTool {
  name: string; description: string;
  input_schema: { type: "object"; properties: Record<string, { type: string; description?: string; enum?: string[] }>; required?: string[] };
}

const CONTEXT_MAX = 20; const STATE_KEY = "session_state_v2";
const MEM_FLUSH = 4;    const TYPING_MS = 4500;

// ─────────────────────────────────────────────────────────────
export class SessionDurableObject {
  private state: DurableObjectState; private env: Env;
  private storage: DurableObjectStorage;
  private session!: SessionState; private initialized = false;
  private memBuf: MemoryChunkInput[] = [];
  private ctxBuilder!: ContextBuilder; private memManager!: MemoryManager;

  constructor(state: DurableObjectState, env: Env) { this.state = state; this.env = env; this.storage = state.storage; }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    const stored = await this.storage.get<SessionState>(STATE_KEY);
    this.session = stored ?? { chatId: "", agentName: this.env.AGENT_DEFAULT ?? "CodeClaw", contextWindow: [], meta: {}, lastActiveAt: Date.now(), createdAt: Date.now() };
    this.ctxBuilder = new ContextBuilder({ DB: this.env.DB, R2: this.env.R2, WORKSPACE_PREFIX: this.env.WORKSPACE_PREFIX, MEMORY_CHUNK_LIMIT: this.env.MEMORY_CHUNK_LIMIT, ANTHROPIC_MODEL: this.env.ANTHROPIC_MODEL } as ContextBuilderEnv);
    this.memManager = new MemoryManager({ DB: this.env.DB, R2: this.env.R2, ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: this.env.ANTHROPIC_MODEL });
    this.initialized = true;
  }
  private async persist(): Promise<void> { this.session.lastActiveAt = Date.now(); await this.storage.put(STATE_KEY, this.session); }
  private rEnv(): RouterEnv { return { DB: this.env.DB, AGENT_DO: this.env.AGENT_DO, ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: this.env.ANTHROPIC_MODEL, R2: this.env.R2 }; }

  async fetch(request: Request): Promise<Response> {
    await this.ensureInit();
    const p = new URL(request.url).pathname;
    try {
      if (request.method === "POST" && p === "/message") return this.onMessage(request);
      if (request.method === "GET"  && p === "/state")   return jsonR(this.session);
      if (request.method === "POST" && p === "/agent")   return this.onSetAgent(request);
      if (request.method === "GET"  && p === "/memory")  return this.onGetMemory();
      if (request.method === "DELETE" && p === "/memory") return this.onClearMemory();
      if (request.method === "GET"  && p === "/stats")   return this.onStats();
      if (request.method === "POST" && p === "/compact") return jsonR(await this.memManager.compact(this.session.chatId, this.session.agentName));
      return new Response("Not Found", { status: 404 });
    } catch (err) { return jsonR({ error: (err as Error).message }, 500); }
  }

  private async onMessage(request: Request): Promise<Response> {
    const msg = await request.json<IncomingMessage>();
    if (!this.session.chatId) {
      this.session.chatId = msg.chatId; this.session.userId = msg.fromUserId; this.session.username = msg.fromUsername; this.session.createdAt = Date.now();
      await this.upsertD1();
    }
    const dup = await this.env.DB.prepare("SELECT id FROM messages WHERE update_id = ?").bind(msg.updateId).first();
    if (dup) return jsonR({ status: "duplicate" });
    await this.logIn(msg);
    const userText = msg.text ?? msg.caption ?? "[media]";
    this.addCtx({ role: "user", content: userText, timestamp: Date.now() });
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    this.loop(msg, userText, writer).catch((e) => { console.error("[SessionDO] loop error:", e); writer.close().catch(() => {}); });
    return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Chat-Id": this.session.chatId, "X-Agent": this.session.agentName } });
  }

  private async loop(msg: IncomingMessage, userText: string, writer: WritableStreamDefaultWriter<Uint8Array>): Promise<void> {
    const enc = new TextEncoder();
    const emit = async (o: unknown) => writer.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
    try {
      // /flow command
      const fc = parseFlowCommand(userText);
      if (fc) {
        await emit({ type: "flow_start", agents: fc.agents, task: fc.task });
        await this.tg(msg.chatId, `🔀 Flow: ${fc.agents.join(" → ")}\n_${fc.task}_`);
        for (const a of fc.agents) {
          const r = await runSubAgent({ env: this.rEnv(), chatId: msg.chatId, parentAgent: this.session.agentName, agentName: a, task: fc.task, context: userText, saveTo: `workspaces/CodeClaw/flow/${a}-${Date.now().toString(36)}.md` });
          await emit({ type: "flow_step", agent: a, ms: r.durationMs });
          await this.tgChunked(msg.chatId, `*${a}:*\n\n${r.output}`);
          if (r.saved) await this.tg(msg.chatId, `💾 \`${r.saved}\``);
        }
        await emit({ type: "done" }); await this.persist(); return;
      }

      // Full coding flow
      if (isCodingFlowRequest(userText)) {
        await emit({ type: "coding_flow_start" });
        await this.tg(msg.chatId, "🦞 Full coding flow…\n_(Plan → Code → Test → Review)_");
        const ctx0 = await this.ctxBuilder.build({ chatId: this.session.chatId, agentName: this.session.agentName, userText, contextWindow: this.session.contextWindow });
        const flow = await runCodingFlow({ chatId: msg.chatId, userText, manifest: ctx0.resolvedAgent as never, currentAgent: this.session.agentName }, this.rEnv());
        for (const s of flow.steps) await emit({ type: "flow_step", agent: s.agent, ms: s.durationMs });
        await this.tgChunked(msg.chatId, flow.finalOutput);
        await emit({ type: "done", agentsUsed: flow.agentsUsed }); await this.persist(); return;
      }

      // Normal path
      const ctx = await this.ctxBuilder.build({ chatId: this.session.chatId, agentName: this.session.agentName, userText, contextWindow: this.session.contextWindow });
      if (ctx.agentSwitched) {
        const prev = this.session.agentName; this.session.agentName = ctx.resolvedAgent.name;
        await logRoutingEvent(this.env.DB, msg.chatId, prev, ctx.resolvedAgent.name, userText, "trigger_score", 0, 0);
        await emit({ type: "agent_switch", from: prev, to: ctx.resolvedAgent.name });
        this.tg(msg.chatId, `🔀 *${ctx.resolvedAgent.name}*…`).catch(() => {});
      }
      if (this.env.ENVIRONMENT === "development") this.snapCtx(msg.chatId, ctx.resolvedAgent.name, ctx.tokenBudget, ctx.ragChunks.length, userText).catch(() => {});
      const stopTyping = this.startTyping(msg.chatId);
      const { fullReply, toolCalls } = await this.callLLM(ctx.messages, ctx.systemPrompt, ctx.resolvedAgent, msg.chatId, emit);
      stopTyping();
      this.addCtx({ role: "assistant", content: fullReply, timestamp: Date.now() });
      this.memBuf.push(
        { sessionId: msg.chatId, agentName: this.session.agentName, role: "user",      content: userText },
        { sessionId: msg.chatId, agentName: this.session.agentName, role: "assistant", content: fullReply }
      );
      for (const tc of toolCalls) this.memBuf.push({ sessionId: msg.chatId, agentName: this.session.agentName, role: "system", content: `Tool:${tc.name}\n${JSON.stringify(tc.input).slice(0,300)}\n${JSON.stringify(tc.result).slice(0,300)}`, importance: 0.7 });
      if (this.memBuf.length >= MEM_FLUSH) { await this.memManager.append(this.memBuf); this.memBuf = []; }
      if (fullReply.trim()) { await this.tgChunked(msg.chatId, fullReply); await this.logOut(msg, fullReply); }
      const stats = await this.memManager.getStats(msg.chatId, this.session.agentName);
      if (stats.totalChunks > 60) this.memManager.compact(msg.chatId, this.session.agentName).catch(() => {});
      await this.persist(); await this.upsertD1();
      await emit({ type: "done", agent: this.session.agentName });
    } finally { writer.close().catch(() => {}); }
  }

  private async callLLM(messages: unknown[], sys: string, agent: AgentDefinition, chatId: string, emit: (o: unknown) => Promise<void>): Promise<{ fullReply: string; toolCalls: Array<{ name: string; input: Record<string,unknown>; result: unknown }> }> {
    const tools = this.buildTools(agent); const tcs: Array<{ name: string; input: Record<string,unknown>; result: unknown }> = [];
    const msgs = [...messages] as unknown[]; let reply = ""; let turns = 0;
    while (turns < 6) {
      turns++;
      const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": this.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "Content-Type": "application/json" }, body: JSON.stringify({ model: agent.model ?? this.env.ANTHROPIC_MODEL, max_tokens: agent.maxTokens ?? parseInt(this.env.MAX_TOKENS, 10), temperature: agent.temperature ?? 0.3, system: sys, stream: true, tools, messages: msgs }) });
      if (!res.ok || !res.body) throw new Error(`Anthropic ${res.status}: ${await res.text().catch(() => "")}`);
      const { text, blocks, stop } = await this.parseSSE(res.body, emit);
      reply += (reply ? "\n" : "") + text;
      if (blocks.length === 0 || stop === "end_turn") break;
      const ac: unknown[] = [];
      if (text) ac.push({ type: "text", text });
      for (const b of blocks) ac.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
      msgs.push({ role: "assistant", content: ac });
      const tr: unknown[] = [];
      for (const b of blocks) {
        const t0 = Date.now(); const r = await this.exec(b.name, b.input, chatId); const ms = Date.now() - t0;
        await this.logTool(chatId, agent.name, b.name, b.input, r, ms);
        await emit({ type: "tool_result", name: b.name, result: r });
        tcs.push({ name: b.name, input: b.input, result: r });
        tr.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(r) });
      }
      msgs.push({ role: "user", content: tr });
      if (stop !== "tool_use") break;
    }
    return { fullReply: reply, toolCalls: tcs };
  }

  private async parseSSE(body: ReadableStream<Uint8Array>, emit: (o: unknown) => Promise<void>): Promise<{ text: string; blocks: Array<{ id: string; name: string; input: Record<string,unknown> }>; stop: string }> {
    const reader = body.getReader(); const dec = new TextDecoder();
    let text = ""; let stop = "end_turn"; let buf = "";
    const tm: Record<number, { id: string; name: string; raw: string }> = {}; let ci = -1;
    outer: while (true) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      const evts = buf.split("\n\n"); buf = evts.pop() ?? "";
      for (const evt of evts) {
        const line = evt.split("\n").find((l) => l.startsWith("data: ")); if (!line) continue;
        const raw = line.slice(6).trim(); if (raw === "[DONE]") break outer;
        let e: AnthropicEvent; try { e = JSON.parse(raw); } catch { continue; }
        switch (e.type) {
          case "content_block_start": if (e.content_block?.type === "tool_use") { ci = e.index ?? Object.keys(tm).length; tm[ci] = { id: e.content_block.id, name: e.content_block.name, raw: "" }; } break;
          case "content_block_delta": if (e.delta?.type === "text_delta") { text += e.delta.text ?? ""; await emit({ type: "text", text: e.delta.text }); } if (e.delta?.type === "input_json_delta" && ci >= 0) { tm[ci]!.raw += e.delta.partial_json ?? ""; } break;
          case "content_block_stop": ci = -1; break;
          case "message_delta": stop = e.delta?.stop_reason ?? stop; break;
          case "message_stop": break outer;
        }
      }
    }
    const blocks = Object.values(tm).map((t) => { let input: Record<string,unknown> = {}; try { input = JSON.parse(t.raw || "{}"); } catch { /**/ } return { id: t.id, name: t.name, input }; });
    return { text, blocks, stop };
  }

  private async exec(name: string, input: Record<string,unknown>, chatId: string): Promise<unknown> {
    const ag = this.session.agentName; const pfx = `workspaces/${ag}/`;
    if (["browser_fetch","browser_screenshot","code_exec"].includes(name)) {
      const r = await registrySkill(name, input, this.env as never, { chatId, agentName: ag });
      return r.ok ? r.output : { error: r.error };
    }
    switch (name) {
      case "fs_read": { const k = input.key ? san(String(input.key)) : pfx + san(String(input.path ?? "")); const o = await this.env.R2.get(k); return o ? { content: await o.text(), key: k } : { error: `Not found: ${k}` }; }
      case "fs_write": { const k = input.key ? san(String(input.key)) : pfx + san(String(input.path ?? "")); const c = String(input.content ?? ""); await this.env.R2.put(k, c, { httpMetadata: { contentType: mime(k) }, customMetadata: { agent: ag, written_at: new Date().toISOString() } }); await this.env.DB.prepare(`INSERT INTO workspace_files (agent_name,r2_key,filename,size_bytes,updated_at) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(r2_key) DO UPDATE SET size_bytes=excluded.size_bytes,updated_at=datetime('now')`).bind(ag,k,k.split("/").pop()??k,c.length).run(); this.ctxBuilder.invalidateR2Cache(k); return { ok: true, key: k, bytes: c.length }; }
      case "fs_list": { const p = input.prefix ? san(String(input.prefix)) : pfx; const l = await this.env.R2.list({ prefix: p, limit: 200 }); return { files: l.objects.map((o) => ({ path: o.key, size: o.size })), truncated: l.truncated }; }
      case "fs_delete": { const k = input.key ? san(String(input.key)) : pfx + san(String(input.path ?? "")); await this.env.R2.delete(k); await this.env.DB.prepare("DELETE FROM workspace_files WHERE r2_key=?").bind(k).run(); this.ctxBuilder.invalidateR2Cache(k); return { ok: true, key: k }; }
      case "sessions_send": { await this.tgChunked((input.chat_id as string) || chatId, String(input.text ?? ""), String(input.parse_mode ?? "Markdown")); return { ok: true }; }
      case "sub_agent": { const r = await runSubAgent({ env: this.rEnv(), chatId, parentAgent: ag, agentName: String(input.agent ?? "PlanBot"), task: String(input.task ?? ""), context: String(input.context ?? ""), saveTo: input.save_to ? String(input.save_to) : undefined }); return { result: r.output, agent: r.agent, saved: r.saved ?? null, ms: r.durationMs }; }
      case "memory_search": { const c = await this.ctxBuilder.bm25MemorySearch(chatId, ag, String(input.query ?? ""), Number(input.top_k ?? 10)); return { chunks: c.map((x) => ({ role: x.role, content: x.content.slice(0,500), score: Math.round(x.bm25Score*100)/100, when: x.createdAt })) }; }
      case "memory_stats": return this.memManager.getStats(chatId, ag);
      case "workspace_context": { const f = san(String(input.file ?? "SOUL.md")); const c = await this.ctxBuilder.loadR2Text(pfx + f); return c ? { file: f, content: c.slice(0,8000) } : { error: `Not found: ${f}` }; }
      default: return { error: `Unknown skill: ${name}` };
    }
  }

  private buildTools(agent: AgentDefinition): AnthropicTool[] {
    const all: AnthropicTool[] = [
      { name:"fs_read",          description:"Read file from R2 workspace.",           input_schema:{ type:"object", properties:{ path:{type:"string"}, key:{type:"string"} }, required:[] } },
      { name:"fs_write",         description:"Write file to R2 workspace.",            input_schema:{ type:"object", properties:{ path:{type:"string"}, key:{type:"string"}, content:{type:"string"}, mime:{type:"string"} }, required:["content"] } },
      { name:"fs_list",          description:"List R2 workspace files.",               input_schema:{ type:"object", properties:{ prefix:{type:"string"} }, required:[] } },
      { name:"fs_delete",        description:"Delete file from R2.",                   input_schema:{ type:"object", properties:{ path:{type:"string"}, key:{type:"string"} }, required:[] } },
      { name:"sessions_send",    description:"Send Telegram message.",                 input_schema:{ type:"object", properties:{ chat_id:{type:"string"}, text:{type:"string"}, parse_mode:{type:"string"} }, required:["text"] } },
      { name:"sub_agent",        description:"Delegate to PlanBot/TestBot/ReviewBot.", input_schema:{ type:"object", properties:{ agent:{type:"string",enum:["PlanBot","TestBot","ReviewBot"]}, task:{type:"string"}, context:{type:"string"}, save_to:{type:"string"} }, required:["agent","task"] } },
      { name:"memory_search",    description:"BM25 search over memory.",               input_schema:{ type:"object", properties:{ query:{type:"string"}, top_k:{type:"string"} }, required:["query"] } },
      { name:"memory_stats",     description:"Memory stats for this session.",         input_schema:{ type:"object", properties:{}, required:[] } },
      { name:"workspace_context",description:"Load workspace file into context.",      input_schema:{ type:"object", properties:{ file:{type:"string"} }, required:["file"] } },
      { name:"browser_fetch",    description:"Fetch URL as text.",                     input_schema:{ type:"object", properties:{ url:{type:"string"}, max_chars:{type:"string"}, selector:{type:"string"} }, required:["url"] } },
      { name:"browser_screenshot",description:"Screenshot URL → R2 PNG.",             input_schema:{ type:"object", properties:{ url:{type:"string"}, r2_key:{type:"string"} }, required:["url"] } },
      { name:"code_exec",        description:"Run sandboxed JS/TS.",                   input_schema:{ type:"object", properties:{ code:{type:"string"}, language:{type:"string",enum:["javascript","typescript"]}, timeout:{type:"string"} }, required:["code"] } },
    ];
    const SM: Record<string,string> = { fs_read:"fs",fs_write:"fs",fs_list:"fs",fs_delete:"fs",sessions_send:"sessions_send",sub_agent:"sub_agent",memory_search:"memory_search",memory_stats:"memory_search",workspace_context:"fs",browser_fetch:"browser",browser_screenshot:"browser",code_exec:"code_exec" };
    return all.filter((t) => agent.role === "orchestrator" || agent.skills.includes(SM[t.name] ?? t.name) || agent.skills.includes(t.name));
  }

  // Helpers
  private addCtx(m: ContextMessage): void { this.session.contextWindow.push(m); if (this.session.contextWindow.length > CONTEXT_MAX*2) this.session.contextWindow = this.session.contextWindow.slice(-CONTEXT_MAX); }
  private rEnv(): RouterEnv { return { DB: this.env.DB, AGENT_DO: this.env.AGENT_DO, ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY, ANTHROPIC_MODEL: this.env.ANTHROPIC_MODEL, R2: this.env.R2 }; }
  private startTyping(chatId: string): () => void { let on = true; const t = () => { if (!on) return; fetch(`${this.env.TELEGRAM_API_URL}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendChatAction`, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({chat_id:chatId,action:"typing"}) }).catch(()=>{}); if (on) setTimeout(t, TYPING_MS); }; setTimeout(t, 0); return () => { on = false; }; }
  private async tg(c: string, t: string, m = "Markdown"): Promise<void> { await fetch(`${this.env.TELEGRAM_API_URL}/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({chat_id:c,text:t,parse_mode:m}) }).catch(()=>{}); }
  private async tgChunked(c: string, t: string, m = "Markdown"): Promise<void> { const cks = splitText(t, 3900); for (const k of cks) { await this.tg(c, k, m); if (cks.length > 1) await sleep(300); } }
  private async upsertD1(): Promise<void> { await this.env.DB.prepare(`INSERT INTO sessions(chat_id,agent_name,state_json,last_active_at)VALUES(?,?,?,datetime('now'))ON CONFLICT(chat_id)DO UPDATE SET agent_name=excluded.agent_name,state_json=excluded.state_json,last_active_at=datetime('now')`).bind(this.session.chatId,this.session.agentName,JSON.stringify(this.session)).run().catch(()=>{}); }
  private async logIn(m: IncomingMessage): Promise<void> { await this.env.DB.prepare(`INSERT OR IGNORE INTO messages(update_id,chat_id,message_id,from_user_id,from_username,direction,content_type,text_content)VALUES(?,?,?,?,?,'in',?,?)`).bind(m.updateId,m.chatId,m.messageId,m.fromUserId??null,m.fromUsername??null,m.contentType,m.text??m.caption??null).run().catch(()=>{}); }
  private async logOut(m: IncomingMessage, t: string): Promise<void> { await this.env.DB.prepare(`INSERT OR IGNORE INTO messages(update_id,chat_id,message_id,direction,content_type,text_content)VALUES(?,?,?,'out','text',?)`).bind(m.updateId+1000000,m.chatId,m.messageId,t.slice(0,2000)).run().catch(()=>{}); }
  private async logTool(s: string, a: string, k: string, i: unknown, o: unknown, ms: number): Promise<void> { await this.env.DB.prepare(`INSERT INTO tool_calls(session_id,agent_name,skill_name,input_json,output_json,duration_ms)VALUES(?,?,?,?,?,?)`).bind(s,a,k,JSON.stringify(i).slice(0,2000),JSON.stringify(o).slice(0,2000),ms).run().catch(()=>{}); }
  private async snapCtx(s: string, a: string, b: TokenBudget, r: number, q: string): Promise<void> { await this.env.DB.prepare(`INSERT INTO context_snapshots(session_id,agent_name,soul_tokens,agents_tokens,rag_chunks,rag_tokens,window_tokens,total_tokens,headroom,rag_query)VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(s,a,b.soulTokens,b.agentsTokens,r,b.ragTokens,b.windowTokens,b.totalEstimate,b.headroom,q.slice(0,200)).run().catch(()=>{}); }
  private async onSetAgent(req: Request): Promise<Response> { const { agentName } = await req.json<{agentName:string}>(); this.session.agentName = agentName; this.ctxBuilder.invalidateManifestCache(); await this.persist(); await this.upsertD1(); return jsonR({ ok:true, agentName }); }
  private async onGetMemory(): Promise<Response> { return jsonR({ memory: await this.memManager.getRecent(this.session.chatId, this.session.agentName, 50) }); }
  private async onClearMemory(): Promise<Response> { this.session.contextWindow = []; this.memBuf = []; await this.memManager.clear(this.session.chatId); await this.persist(); return jsonR({ ok:true }); }
  private async onStats(): Promise<Response> { const m = await this.memManager.getStats(this.session.chatId, this.session.agentName); const t = this.ctxBuilder.estimateTokenBudget("","","" as never,this.session.contextWindow); return jsonR({ memory:m, tokens:t, session:this.session }); }
}

// ── AgentDurableObject ────────────────────────────────────────
export class AgentDurableObject {
  private state: DurableObjectState; private env: Env;
  constructor(state: DurableObjectState, env: Env) { this.state = state; this.env = env; }
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/task") return this.handleTask(req);
    return new Response("Not Found", { status: 404 });
  }
  private async handleTask(req: Request): Promise<Response> {
    const b = await req.json<{ parentAgent:string; agentName:string; chatId:string; task:string; context:string }>();
    const row = await this.env.DB.prepare("SELECT * FROM agents WHERE name=?").bind(b.agentName).first<{ system_prompt?:string|null; description?:string; model?:string; max_tokens?:number; temperature?:number; soul_r2_key?:string }>();
    let soul = ""; if (row?.soul_r2_key) { const o = await this.env.R2.get(row.soul_r2_key).catch(()=>null); if (o) soul = await o.text(); }
    const sys = row?.system_prompt ?? `You are ${b.agentName}, sub-agent of ${b.parentAgent} in SLC LAW.\n${row?.description??""}\n${soul?`<soul>\n${soul}\n</soul>`:""}\nComplete the task precisely.`;
    const res = await fetch("https://api.anthropic.com/v1/messages", { method:"POST", headers:{"x-api-key":this.env.ANTHROPIC_API_KEY,"anthropic-version":"2023-06-01","Content-Type":"application/json"}, body:JSON.stringify({ model:row?.model??this.env.ANTHROPIC_MODEL, max_tokens:row?.max_tokens??2048, temperature:row?.temperature??0.5, system:sys, messages:[{ role:"user", content:b.context?`<context>\n${b.context}\n</context>\n\n<task>\n${b.task}\n</task>`:b.task }] }) });
    const d = await res.json<{content:Array<{type:string;text?:string}>}>();
    return new Response(d.content.filter((x)=>x.type==="text").map((x)=>x.text??"").join("\n").trim(), { status:200 });
  }
}

// ── Utils ─────────────────────────────────────────────────────
function jsonR(d: unknown, s = 200): Response { return new Response(JSON.stringify(d), { status:s, headers:{"Content-Type":"application/json"} }); }
function san(p: string): string { return p.replace(/\.\.\//g,"").replace(/^\//,"").trim(); }
function mime(k: string): string { const e = k.split(".").pop()?.toLowerCase()??""; return ({ts:"text/plain",js:"text/javascript",md:"text/markdown",json:"application/json",sql:"text/plain",html:"text/html",css:"text/css"} as Record<string,string>)[e]??"text/plain"; }
function splitText(t: string, max: number): string[] { const r:string[]=[]; let p=0; while(p<t.length){ let e=p+max; if(e<t.length){const n=t.lastIndexOf("\n",e);if(n>p)e=n;} r.push(t.slice(p,e)); p=e; } return r; }
function sleep(ms: number): Promise<void> { return new Promise((r)=>setTimeout(r,ms)); }
