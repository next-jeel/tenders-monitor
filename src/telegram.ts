import { HttpStatusError, redactSecret, safeFetchText, type FetchLike } from "./http.js";
import type { Logger } from "./logger.js";
import type { TenderRow } from "./models.js";

const TELEGRAM_HOST = "api.telegram.org";
const MAX_MESSAGE_LEN = 4096; // Telegram Bot API hard limit per message
const MAX_DESCRIPTION_LEN = 180;
const MAX_TITLE_LEN = 300;
const MAX_SITE_LEN = 80;
const MAX_REF_LEN = 120;
const MAX_LINK_LEN = 500;
const TELEGRAM_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export interface TelegramOptions {
  botToken?: string;
  chatId?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface TelegramChunk {
  text: string;
  tenders: TenderRow[];
}

export interface TelegramDeliveryResult {
  allSent: boolean;
  sentCount: number;
  totalChunks: number;
  deliveredTenders: TenderRow[];
}

function resolveCredentials(botToken?: string, chatId?: string): [string, string] {
  const token = (botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const cid = (chatId ?? process.env.TELEGRAM_CHAT_ID ?? "").trim();
  return [token, cid];
}

export function telegramCredentialsConfigured(botToken?: string, chatId?: string): boolean {
  const [token, cid] = resolveCredentials(botToken, chatId);
  return Boolean(token && cid);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function urgencyLabel(daysLeft: number | null): string {
  if (daysLeft === null) return "";
  if (daysLeft <= 3) return " [URGENT]";
  if (daysLeft <= 7) return " [Soon]";
  return "";
}

function clipText(text: string, limit = MAX_DESCRIPTION_LEN): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, Math.max(0, limit));
  const spaceIdx = cut.lastIndexOf(" ");
  return (spaceIdx > 0 ? cut.slice(0, spaceIdx) : cut) + "...";
}

function renderTenderBlock(
  t: TenderRow,
  index: number,
  limits: { title: number; site: number; ref: number; desc: number; includeLink: boolean },
): string {
  const urgency = urgencyLabel(t.daysLeft);
  const deadline = t.closeDate || "Unknown";
  const days = t.daysLeft !== null ? ` (${t.daysLeft}d left)` : "";

  const lines = [
    `<b>${index}.${escapeHtml(urgency)} [${escapeHtml(t.companyMatch)}]</b>`,
    escapeHtml(clipText(t.title, limits.title)),
    `Source: ${escapeHtml(clipText(t.site, limits.site))} | Ref: ${escapeHtml(clipText(t.refNumber, limits.ref))}`,
    `Deadline: ${escapeHtml(`${deadline}${days}`)}`,
  ];
  if (t.description && limits.desc > 0) {
    lines.push(`Scope: ${escapeHtml(clipText(t.description, limits.desc))}`);
  }
  if (t.link && limits.includeLink) {
    const trimmedLink = t.link.trim();
    const safeHref = escapeHtml(trimmedLink.length <= MAX_LINK_LEN ? trimmedLink : trimmedLink.slice(0, MAX_LINK_LEN));
    if (safeHref.length <= MAX_LINK_LEN * 2) {
      lines.push(`<a href="${safeHref}">View tender</a>`);
    }
  }
  return lines.join("\n");
}

function formatTender(t: TenderRow, index: number): string {
  let titleLimit = MAX_TITLE_LEN;
  let siteLimit = MAX_SITE_LEN;
  let refLimit = MAX_REF_LEN;
  let descLimit = MAX_DESCRIPTION_LEN;
  let includeLink = Boolean(t.link && t.link.trim());

  let formatted = renderTenderBlock(t, index, {
    title: titleLimit,
    site: siteLimit,
    ref: refLimit,
    desc: descLimit,
    includeLink,
  });

  // Progressively trim fields before HTML escaping so a single entry never breaks HTML tags or exceeds 4096 chars.
  if (formatted.length > MAX_MESSAGE_LEN && descLimit > 0) {
    descLimit = 0;
    formatted = renderTenderBlock(t, index, {
      title: titleLimit,
      site: siteLimit,
      ref: refLimit,
      desc: descLimit,
      includeLink,
    });
  }
  if (formatted.length > MAX_MESSAGE_LEN && includeLink) {
    includeLink = false;
    formatted = renderTenderBlock(t, index, {
      title: titleLimit,
      site: siteLimit,
      ref: refLimit,
      desc: descLimit,
      includeLink,
    });
  }
  while (formatted.length > MAX_MESSAGE_LEN && (titleLimit > 32 || refLimit > 24 || siteLimit > 20)) {
    titleLimit = Math.max(32, Math.floor(titleLimit / 2));
    refLimit = Math.max(24, Math.floor(refLimit / 2));
    siteLimit = Math.max(20, Math.floor(siteLimit / 2));
    formatted = renderTenderBlock(t, index, {
      title: titleLimit,
      site: siteLimit,
      ref: refLimit,
      desc: descLimit,
      includeLink,
    });
  }
  return formatted;
}

export function buildMessageChunks(tenders: readonly TenderRow[], dateStr: string): TelegramChunk[] {
  const climatech = tenders.filter((t) => t.companyMatch === "Climatech" || t.companyMatch === "Both");
  const evs = tenders.filter((t) => t.companyMatch === "EVS" || t.companyMatch === "Both");

  const parts: Array<{ text: string; tender?: TenderRow }> = [
    {
      text: `<b>KSA EV Tenders - ${escapeHtml(clipText(dateStr, 40))}</b>\n${tenders.length} new match${tenders.length === 1 ? "" : "es"} found`,
    },
  ];

  if (climatech.length > 0) {
    parts.push({ text: `\n<b>Climatech Charger (${climatech.length})</b>` });
    climatech.forEach((t, idx) => parts.push({ text: "\n" + formatTender(t, idx + 1), tender: t }));
  }
  if (evs.length > 0) {
    parts.push({ text: `\n<b>EVS (${evs.length})</b>` });
    evs.forEach((t, idx) => parts.push({ text: "\n" + formatTender(t, idx + 1), tender: t }));
  }

  const fullText = parts.map((p) => p.text).join("\n");
  if (fullText.length <= MAX_MESSAGE_LEN) {
    return [{ text: fullText, tenders: [...tenders] }];
  }

  const chunks: TelegramChunk[] = [];
  let currentText = "";
  let currentTenders: TenderRow[] = [];
  for (const part of parts) {
    const trimmedPart = part.text.trimStart();
    if (currentText && currentText.length + part.text.length + 1 > MAX_MESSAGE_LEN) {
      chunks.push({ text: currentText, tenders: currentTenders });
      currentText = trimmedPart;
      currentTenders = part.tender ? [part.tender] : [];
    } else {
      currentText = currentText ? `${currentText}\n${part.text}` : trimmedPart;
      if (part.tender) currentTenders.push(part.tender);
    }
  }
  if (currentText) {
    chunks.push({ text: currentText, tenders: currentTenders });
  }
  return chunks;
}

export function buildMessages(tenders: readonly TenderRow[], dateStr: string): string[] {
  return buildMessageChunks(tenders, dateStr).map((c) => c.text);
}

async function postTelegramMessage(
  url: string,
  payload: Record<string, unknown>,
  token: string,
  opts: TelegramOptions,
): Promise<boolean> {
  try {
    const res = await safeFetchText(url, {
      method: "POST",
      allowedHosts: [TELEGRAM_HOST],
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
      maxAttempts: 3,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      retryableStatuses: TELEGRAM_RETRYABLE_STATUSES,
      secretToRedact: token,
      logger: opts.logger,
      fetchImpl: opts.fetchImpl,
      sleepImpl: opts.sleepImpl,
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      const excerpt = redactSecret(res.text.replace(/\s+/g, " ").slice(0, 300), token);
      opts.logger?.error(`Telegram API returned non-JSON body — ${excerpt}`);
      return false;
    }
    if (!parsed || typeof parsed !== "object" || (parsed as { ok?: unknown }).ok !== true) {
      const excerpt = redactSecret(res.text.replace(/\s+/g, " ").slice(0, 300), token);
      opts.logger?.error(`Telegram API returned ok=false — ${excerpt}`);
      return false;
    }
    return true;
  } catch (err) {
    if (err instanceof HttpStatusError) {
      const excerpt = redactSecret(err.bodyText.replace(/\s+/g, " ").slice(0, 300), token);
      opts.logger?.error(`Telegram API error: ${err.status} — ${excerpt}`);
      return false;
    }
    const name = err instanceof Error ? err.name : "Error";
    opts.logger?.error(`Telegram send failed with ${name}`);
    return false;
  }
}

export async function sendTelegramAlertDetailed(
  tenders: readonly TenderRow[],
  dateStr: string,
  opts: TelegramOptions = {},
): Promise<TelegramDeliveryResult> {
  const [token, cid] = resolveCredentials(opts.botToken, opts.chatId);
  if (!token || !cid) {
    opts.logger?.warning("Telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing)");
    return { allSent: false, sentCount: 0, totalChunks: 0, deliveredTenders: [] };
  }
  if (tenders.length === 0) {
    opts.logger?.info("No matched tenders; Telegram digest not sent");
    return { allSent: false, sentCount: 0, totalChunks: 0, deliveredTenders: [] };
  }

  const url = `https://${TELEGRAM_HOST}/bot${token}/sendMessage`;
  const chunks = buildMessageChunks(tenders, dateStr);
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const succeededTenders = new Set<TenderRow>();
  const failedTenders = new Set<TenderRow>();
  let sentCount = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const ok = await postTelegramMessage(
      url,
      {
        chat_id: cid,
        text: chunk.text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      },
      token,
      opts,
    );
    if (ok) {
      sentCount += 1;
      for (const tender of chunk.tenders) succeededTenders.add(tender);
      opts.logger?.info(`Telegram message sent (${chunk.text.length} chars)`);
      if (i < chunks.length - 1) await sleep(500);
    } else {
      for (const tender of chunk.tenders) failedTenders.add(tender);
    }
  }

  const deliveredTenders = tenders.filter((t) => succeededTenders.has(t) && !failedTenders.has(t));
  return {
    allSent: sentCount === chunks.length,
    sentCount,
    totalChunks: chunks.length,
    deliveredTenders,
  };
}

export async function sendTelegramAlert(
  tenders: readonly TenderRow[],
  dateStr: string,
  opts: TelegramOptions = {},
): Promise<boolean> {
  const result = await sendTelegramAlertDetailed(tenders, dateStr, opts);
  return result.allSent;
}

export async function sendTelegramTestMessage(opts: TelegramOptions = {}): Promise<boolean> {
  const [token, cid] = resolveCredentials(opts.botToken, opts.chatId);
  if (!token || !cid) {
    opts.logger?.warning("Telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing)");
    return false;
  }

  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 16)} UTC`;
  const text = `<b>KSA EV Tender Monitor test</b>\nTelegram is connected.\nGenerated at: ${escapeHtml(stamp)}`;
  const url = `https://${TELEGRAM_HOST}/bot${token}/sendMessage`;
  const ok = await postTelegramMessage(
    url,
    {
      chat_id: cid,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    token,
    opts,
  );
  if (ok) {
    opts.logger?.info("Telegram test message sent");
  }
  return ok;
}
