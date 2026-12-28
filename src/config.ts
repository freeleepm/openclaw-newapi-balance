export const PLUGIN_ID = "openclaw-newapi-balance";

export interface Member {
  channel: string;
  senderId: string;
  agentIds?: string[];
}
export interface AlertRecipient { channel: string; to: string; accountId?: string }
export interface PluginConfig {
  platforms: Record<string, { billingScope: "account" | "token" }>;
  providers: Record<string, { accountBilling: boolean }>;
  allowedSenders: Member[];
  cacheSeconds: number;
  timeoutMs: number;
  quotaNotice: { enabled: boolean; message: string };
  balanceAlert: { enabled: boolean; threshold: number; checkMinutes: number; recipients: AlertRecipient[]; agentIds?: string[] };
}

export class BalanceError extends Error {
  constructor(public code: string, message: string, public retryAt?: number) {
    super(message);
    this.name = "BalanceError";
  }
}

export function parseConfig(raw: unknown): PluginConfig {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const providers: PluginConfig["providers"] = {};
  const platforms: PluginConfig["platforms"] = {};
  if (value.platforms !== undefined) {
    if (!value.platforms || typeof value.platforms !== "object" || Array.isArray(value.platforms)) throw new BalanceError("CONFIG", "平台查询配置无效。");
    for (const [url, rawSettings] of Object.entries(value.platforms)) {
      const scope = rawSettings && typeof rawSettings === "object" ? (rawSettings as Record<string, unknown>).billingScope : undefined;
      if (scope !== "account" && scope !== "token") throw new BalanceError("CONFIG", "平台余额口径必须明确设置。");
      const root = apiRoot(url);
      if (Object.hasOwn(platforms, root)) throw new BalanceError("CONFIG", "同一平台存在重复配置，请合并后重试。");
      platforms[root] = { billingScope: scope };
    }
  }
  if (value.providers && typeof value.providers === "object" && !Array.isArray(value.providers)) {
    for (const [id, options] of Object.entries(value.providers)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(id) || !options || typeof options !== "object") {
        throw new BalanceError("CONFIG", "余额插件的供应商配置无效。");
      }
      providers[id] = { accountBilling: (options as Record<string, unknown>).accountBilling === true };
    }
  }
  const allowedSenders: Member[] = [];
  if (Array.isArray(value.allowedSenders)) {
    for (const member of value.allowedSenders) {
      if (!member || typeof member !== "object" || typeof member.channel !== "string" ||
          typeof member.senderId !== "string" || !member.channel.trim() || !member.senderId.trim() ||
          member.channel.includes("*") || member.senderId.includes("*") ||
          (member.agentIds !== undefined && (!Array.isArray(member.agentIds) ||
            member.agentIds.some((id: unknown) => typeof id !== "string" || !id || id.includes("*"))))) {
        throw new BalanceError("CONFIG", "查询成员必须指定渠道和用户 ID，不支持通配符。");
      }
      allowedSenders.push({ channel: member.channel.trim(), senderId: member.senderId.trim(),
        ...(member.agentIds !== undefined ? { agentIds: member.agentIds } : {}) });
    }
  }
  const bounded = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
  const notice = value.quotaNotice && typeof value.quotaNotice === "object"
    ? value.quotaNotice as Record<string, unknown> : {};
  const message = notice.message === undefined ? "积分不足，请联系管理员充值。" : notice.message;
  if (typeof message !== "string" || !message.trim() || message.length > 300 || /sk-[A-Za-z0-9_-]+/.test(message)) {
    throw new BalanceError("CONFIG", "积分不足提示文案无效。");
  }
  return { platforms, providers, allowedSenders, balanceAlert: parseAlert(value.balanceAlert), quotaNotice: { enabled: notice.enabled === true, message: message.trim() }, cacheSeconds: bounded(value.cacheSeconds, 60, 10, 300),
    timeoutMs: bounded(value.timeoutMs, 8000, 1000, 15000) };
}

function parseAlert(raw: unknown): PluginConfig["balanceAlert"] {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const fail = (message: string): never => { throw new BalanceError("CONFIG", message); };
  const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("*");
  const threshold = value.threshold ?? 5, checkMinutes = value.checkMinutes ?? 10;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) return fail("余额提醒金额必须大于 0。");
  if (typeof checkMinutes !== "number" || !Number.isInteger(checkMinutes) || checkMinutes < 5 || checkMinutes > 1440) {
    return fail("余额提醒的检查间隔应为 5 到 1440 分钟。");
  }
  const recipients: AlertRecipient[] = [];
  if (value.recipients !== undefined && !Array.isArray(value.recipients)) return fail("余额提醒接收人配置无效。");
  for (const item of (value.recipients ?? []) as Record<string, unknown>[]) {
    if (!item || !text(item.channel) || !text(item.to) || (item.accountId !== undefined && !text(item.accountId))) {
      return fail("余额提醒接收人必须指定渠道和接收地址，不支持通配符。");
    }
    const to = item.to.trim();
    // Balances are private: refuse the group addresses that can be recognized.
    if (/^(?:[a-z]+:)?(?:group|chat|channel|room):|^(?:[a-z]+:)?(?:oc_|-\d)|@(?:g\.us|chatroom)$/i.test(to)) {
      return fail("余额提醒只能发给个人私聊，不能发到群。");
    }
    const recipient = { channel: item.channel.trim(), to, ...(text(item.accountId) ? { accountId: item.accountId.trim() } : {}) };
    if (!recipients.some(r => r.channel === recipient.channel && r.to === to && r.accountId === recipient.accountId)) recipients.push(recipient);
  }
  if (value.agentIds !== undefined && (!Array.isArray(value.agentIds) || !value.agentIds.every(text))) return fail("余额提醒的助手范围配置无效。");
  if (value.enabled === true && !recipients.length) return fail("开启余额提醒时至少要配置一位接收人。");
  return { enabled: value.enabled === true, threshold, checkMinutes, recipients,
    ...(value.agentIds !== undefined ? { agentIds: value.agentIds as string[] } : {}) };
}

export function apiRoot(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new BalanceError("CONFIG", "供应商地址无效。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new BalanceError("CONFIG", "余额查询仅允许无用户名、密码或查询参数的 HTTPS 供应商地址。");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/";
  return url.toString();
}

export function safeText(value: unknown, max = 80): string {
  return typeof value === "string" ? value.replace(/sk-[a-zA-Z0-9_-]+/g, "[已隐藏凭据]")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, max) : "";
}

export function publicError(error: unknown): { code: string; message: string; retryAt?: string } {
  if (error instanceof BalanceError) {
    return { code: error.code, message: error.message,
      ...(error.retryAt ? { retryAt: new Date(error.retryAt).toISOString() } : {}) };
  }
  return { code: "UNAVAILABLE", message: "余额查询暂时不可用，请稍后重试；未将失败解释为余额为零。" };
}
