import { formatUserDate } from "@/lib/time/utils";
import { sanitizeEmailHtml } from "@/app/(dashboard)/inbox/[messageId]/email-html-sanitizer";
import { escapeHtml, textToHtml, wrapQuotedHtml } from "@/components/compose/rich-text-utils";
import { stripLinkBlockHtml, stripLinkBlockText } from "@/lib/email/link-block-utils";
import type { ForwardDraftInput } from "./types";
export { htmlToPlainText } from "@/components/compose/rich-text-utils";

const QUOTE_STYLE = "margin:0 0 0 0;border-left:1px solid #ccc;padding-left:1ex;opacity:0.6";

/**
 * The original as it may be quoted: sanitised HTML, or its text. Its download block is left out, so its link
 * does not reach the new recipients and still ends when the sender ends it.
 */
function quotableOriginal(bodyText: string | null | undefined, bodyHtml: string | null | undefined) {
  return bodyHtml ? sanitizeEmailHtml(stripLinkBlockHtml(bodyHtml), { forOutgoing: true }) : textToHtml(stripLinkBlockText(bodyText));
}

/**
 * The folded quote under a reply: the "On <date>, <sender> wrote:" line every
 * client recognises, then the original as HTML (sanitised) or as text.
 */
export function buildReplyQuoteHtml(
  senderAddress: string,
  sentAt: string | null | undefined,
  bodyText: string | null | undefined,
  bodyHtml: string | null | undefined,
) {
  const original = quotableOriginal(bodyText, bodyHtml);
  if (!original) return null;
  const when = sentAt ? formatUserDate(sentAt, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "an earlier date";
  return wrapQuotedHtml(
    `<div style="margin-top:1.4em">On ${escapeHtml(when)}, ${escapeHtml(senderAddress)} wrote:</div><blockquote style="${QUOTE_STYLE}">${original}</blockquote>`,
  );
}

/** The header block mail clients put above a forwarded message, as folded HTML. */
export function buildForwardHtml(
  message: ForwardDraftInput["message"],
  bodyText: string | null | undefined,
  bodyHtml: string | null | undefined,
) {
  const lines = [
    `From: ${message.fromAddr}`,
    `Date: ${formatUserDate(message.createdAt, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}`,
    `Subject: ${message.subject ?? "(no subject)"}`,
    `To: ${message.toAddr}`,
  ];
  if (message.ccAddr) lines.push(`Cc: ${message.ccAddr}`);
  const header = `<div>---------- Forwarded message ---------<br>${lines.map(escapeHtml).join("<br>")}</div><br>`;
  const original = quotableOriginal(bodyText, bodyHtml);
  return wrapQuotedHtml(`${header}${original ?? ""}`);
}
