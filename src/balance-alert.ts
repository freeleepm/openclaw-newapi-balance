import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { apiRoot, PLUGIN_ID, publicError, safeText, type AlertRecipient, type PluginConfig } from "./config.js";
import { convertQuota, type Credential, type Snapshot } from "./client.js";
import { formatTime } from "./period.js";

/** Proactive balance alerts. Text is fixed and sent straight through the channel,
 * never through a model, so it still goes out when the balance is zero. */

export type Level = "low" | "empty";
interface Pending { level: Level; delivered: string[]; retryAt: Record<string, number> }
export type AlertState = Record<string, Pending>;
export type SendOutcome = "sent" | "retry" | "queued";
export interface AlertDeps {
  config: () => OpenClawConfig;
  settings: (config: OpenClawConfig) => PluginConfig;
  agents: (config: OpenClawConfig) => string[];
  credential: (config: OpenClawConfig, agentId: string, signal: AbortSignal) => Promise<Credential>;
  query: (credential: Credential, signal: AbortSignal) => Promise<Snapshot>;
  send: (config: OpenClawConfig, recipient: AlertRecipient, text: string, signal?: AbortSignal) => Promise<SendOutcome>;
  load: () => Promise<AlertState>;
  save: (state: AlertState) => Promise<void>;
  warn: (message: string) => void;
  now?: () => number;
}

const UNCERTAIN_RETRY_MS = 60 * 60_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
export const recipientId = (r: AlertRecipient) => hash(JSON.stringify([r.channel, r.accountId ?? "", r.to]));

export interface Reading { available: number; unit: "CNY" | "USD" | "积分"; scope: "account" | "key" }

/** What still can be spent: the account, or this Key's own limit when that is
 * smaller. Undefined when it cannot be proven; a failed query is never "zero". */
export function readBalance(s: Snapshot): Reading | undefined {
  if (s.stale || !s.display) return undefined;
  const { unit } = s.display;
  const account = s.account?.available;
  const key = s.token && !s.token.unlimited && s.token.availableQuota !== undefined
    ? convertQuota(s.token.availableQuota, s.display) : undefined;
  if (key !== undefined && (account === undefined || key < account)) return { available: key, unit, scope: "key" };
  return account === undefined ? undefined : { available: account, unit, scope: "account" };
}

/** The level to remember next. Small movements around a limit (refunds, final
 * settlements) do not re-arm an alert; a real top-up does. */
export function nextLevel(available: number, threshold: number, previous?: Level): Level | undefined {
  if (available < 0.005) return "empty"; // shown as 0.00
  if (previous === "empty" && available < threshold * 0.2) return "empty";
  if (available < threshold) return "low";
  return previous && available < threshold * 1.2 ? "low" : undefined;
}

const money = (value: number, unit: Reading["unit"]) => {
  const text = (Math.abs(value) < 0.005 ? 0 : value).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return unit === "CNY" ? `¥${text}` : unit === "USD" ? `$${text} USD` : `${text} 积分`;
};

export function alertText(level: Level, reading: Reading, threshold: number, agents: string[], at: string): string {
  const what = reading.scope === "account" ? "账户余额" : "当前 Key 额度";
  const shown = agents.slice(0, 10).map(id => safeText(id, 40)).join("、") + (agents.length > 10 ? ` 等 ${agents.length} 个` : "");
  return [
    level === "empty" ? `【余额已用完】${what}已用完，助手已无法正常回复，请立即充值。`
      : `【余额不足】${what}低于 ${money(threshold, reading.unit)}，用完后助手将无法回复，请尽快充值。`,
    `当前剩余：${money(reading.available, reading.unit)}`,
    `使用此余额的助手：${shown}`,
    `查询时间：${formatTime(at)}（北京时间）`,
  ].join("\n");
}

export function createBalanceAlert(deps: AlertDeps) {
  const now = deps.now ?? Date.now;
  const warned = new Map<string, string>();
  // The same problem is logged once until it changes, not every check.
  const warn = (key: string, message?: string) => {
    if (!message) { warned.delete(key); return; }
    if (warned.get(key) === message) return;
    warned.set(key, message);
    deps.warn(message);
  };

  async function check(signal: AbortSignal): Promise<void> {
    const config = deps.config(), settings = deps.settings(config), alert = settings.balanceAlert;
    if (!alert.enabled) return;
    // Agents sharing one Key are one query and one alert.
    const groups = new Map<string, { credential: Credential; agents: string[] }>();
    for (const agentId of deps.agents(config)) {
      try {
        const credential = await deps.credential(config, agentId, signal);
        const id = hash(`${apiRoot(credential.baseUrl)}|${credential.apiKey}`);
        const group = groups.get(id);
        if (group) group.agents.push(agentId); else groups.set(id, { credential, agents: [agentId] });
        warn(`agent:${agentId}`);
      } catch (error) { warn(`agent:${agentId}`, `余额提醒未覆盖助手 ${safeText(agentId)}：${publicError(error).message}`); }
    }
    signal.throwIfAborted();
    const state = await deps.load();
    // Different Keys of one account report the same balance: tell people once.
    const due = new Map<string, { ids: string[]; level: Level; reading: Reading; agents: string[]; at: string }>();
    let changed = false;
    for (const [id, { credential, agents }] of groups) {
      let snapshot: Snapshot;
      try { snapshot = await deps.query(credential, signal); }
      catch (error) { signal.throwIfAborted(); warn(`query:${id}`, `余额查询失败，本次不提醒：${publicError(error).message}`); continue; }
      const reading = readBalance(snapshot);
      if (!reading) {
        warn(`query:${id}`, `无法确认余额，本次不提醒：${snapshot.issues[0]?.message ?? "平台没有返回可判断的余额。"}`);
        continue;
      }
      warn(`query:${id}`);
      const previous = state[id];
      const level = nextLevel(reading.available, alert.threshold, previous?.level);
      if (!level) { if (previous) { delete state[id]; changed = true; } continue; }
      if (previous?.level !== level) {
        // Partly topped up after running out: known already, but arm "empty" again.
        const known = previous?.level === "empty" && level === "low";
        state[id] = { level, delivered: known ? alert.recipients.map(recipientId) : [], retryAt: {} };
        changed = true;
      }
      const same = `${level}|${apiRoot(credential.baseUrl)}|${reading.scope === "account"
        ? `${reading.available}|${snapshot.account!.used}` : id}`;
      const entry = due.get(same);
      if (entry) { entry.ids.push(id); entry.agents.push(...agents); }
      else due.set(same, { ids: [id], level, reading, agents: [...agents], at: snapshot.queriedAt });
    }
    if (changed) await deps.save(state);
    for (const { ids, level, reading, agents, at } of due.values()) {
      for (const recipient of alert.recipients) {
        const who = recipientId(recipient);
        const waiting = ids.filter(id => !state[id]!.delivered.includes(who) && (state[id]!.retryAt[who] ?? 0) <= now());
        if (!waiting.length) continue;
        signal.throwIfAborted();
        // Another Key of this account already told this person at this level.
        const told = ids.some(id => state[id]!.delivered.includes(who));
        let outcome: SendOutcome = "sent";
        if (!told) {
          try { outcome = await deps.send(config, recipient, alertText(level, reading, alert.threshold, agents, at), signal); }
          catch { outcome = "retry"; }
        }
        for (const id of waiting) {
          if (outcome === "sent") { state[id]!.delivered.push(who); delete state[id]!.retryAt[who]; }
          // The host may still deliver a queued message, so wait before trying again.
          else if (outcome === "queued") state[id]!.retryAt[who] = now() + UNCERTAIN_RETRY_MS;
        }
        warn(`send:${who}`, outcome === "sent" ? undefined : `余额提醒没有送达（渠道 ${safeText(recipient.channel)}），稍后重试。`);
        // Saved after each person: a restart midway repeats nobody.
        await deps.save(state);
      }
    }
  }
  return { check };
}

/** A plain channel message; no agent run and no model call. */
export async function sendDirect(config: OpenClawConfig, recipient: AlertRecipient, text: string,
  signal?: AbortSignal, send: typeof sendDurableMessageBatch = sendDurableMessageBatch): Promise<SendOutcome> {
  let queued = false;
  try {
    const result = await send({ cfg: config, channel: recipient.channel, to: recipient.to,
      ...(recipient.accountId ? { accountId: recipient.accountId } : {}),
      payloads: [{ text }], durability: "best_effort", signal, onDeliveryIntent: () => { queued = true; } });
    if (result.status === "sent" || result.status === "partial_failed") return "sent";
    // The platform took it but gave no message id: sending again would repeat it.
    if (result.status === "suppressed" && result.reason === "adapter_returned_no_identity") return "sent";
  } catch { /* reported by the outcome; provider errors may hold private data */ }
  return queued ? "queued" : "retry";
}

export function alertStore(stateDir: string) {
  const file = join(stateDir, PLUGIN_ID, "balance-alert.json");
  let memory: AlertState | undefined; // a read-only disk must not repeat alerts every check
  return {
    load: async (): Promise<AlertState> => {
      if (memory) return memory;
      let value: unknown;
      try { value = JSON.parse(await readFile(file, "utf8")); } catch { value = {}; } // missing or broken: start over
      memory = {};
      for (const [id, raw] of Object.entries(value && typeof value === "object" ? value : {})) {
        const item = raw as Partial<Pending> | null;
        if ((item?.level !== "low" && item?.level !== "empty") || !Array.isArray(item.delivered)) continue;
        memory[id] = { level: item.level, delivered: item.delivered.filter(x => typeof x === "string"),
          retryAt: item.retryAt && typeof item.retryAt === "object" ? item.retryAt : {} };
      }
      return memory;
    },
    save: async (state: AlertState) => {
      memory = state;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    },
  };
}

/** Checks one after another, never overlapping. */
export function startLoop(check: (signal: AbortSignal) => Promise<void>, minutes: () => number,
  warn: (message: string) => void, firstDelayMs = 30_000) {
  const abort = new AbortController();
  let timer: NodeJS.Timeout, running: Promise<void> = Promise.resolve();
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      running = check(abort.signal)
        .catch(error => { if (!abort.signal.aborted) warn(`余额提醒检查失败：${publicError(error).message}`); })
        .finally(() => { if (!abort.signal.aborted) schedule(minutes() * 60_000); });
    }, delay);
    timer.unref();
  };
  schedule(firstDelayMs);
  return async () => { abort.abort(); clearTimeout(timer); await running; };
}
