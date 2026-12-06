/**
 * Readable text for showing ONE original message to its owner (the V4 / Dock "Conversation", fetched on request and
 * never stored). The pipeline's own extraction (gmail.ts extractText, 4,000 characters, whitespace flattened) feeds
 * classification and stays exactly as it is; this one keeps what a reader needs:
 *   - the sender's plain-text part when it is real text; otherwise the HTML part (a "plain" part that still carries
 *     markup or HTML comments is not real text);
 *   - paragraphs and line breaks (block tags, <br>, list items), links as "label <https://…>", entities decoded;
 *   - no comments, head, style, script, hidden preheaders or zero-width padding.
 * readableBody is plain text: the client escapes it and turns only http(s) URLs into links. readableHtml is the
 * sender's own HTML for faithful display, cleaned here (no scripts, frames, forms, event handlers or script URLs) and
 * shown by the client only inside a sandboxed frame with scripts off; the page's policy blocks every remote load
 * (tracking pixels included). The text stays the fallback.
 */

export interface ReadablePart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: ReadablePart[];
}

/** Part bytes (base64url) in the part's declared charset; UTF-8 when absent or unknown. */
function decodePart(p: ReadablePart): string {
  const bytes = Buffer.from((p.body?.data ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const type = p.headers?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  const charset = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(type)?.[1] ?? "utf-8";
  try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString("utf8"); }
}

/** First body part of this type, depth first, skipping attachments. */
function find(part: ReadablePart | undefined, type: string): ReadablePart | null {
  if (!part) return null;
  if (part.mimeType === type && part.body?.data && !part.filename) return part;
  for (const p of part.parts ?? []) { const hit = find(p, type); if (hit) return hit; }
  return null;
}

const NAMED: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", bull: "•", middot: "·", zwnj: "", zwj: "", shy: "",
};
/** HTML entities to characters (numeric and the common named ones; an unknown name is left as written). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// Marks a link while tags are stripped (the final form "<https://…>" would itself look like a tag).
const L0 = "\u0001", L1 = "\u0002";
// Paragraph-level ends leave a blank line; line-level ends (div, row) a line break; list items start their own line.
const PARA_END = /<\/(?:p|h[1-6]|table|blockquote|ul|ol)\s*>/gi, LINE_END = /<\/(?:div|tr|section|article|header|footer|center)\s*>/gi;

/*
 * Every scan below is linear in the message size: removals walk with indexOf, and every pattern that could otherwise
 * re-scan to the end of the text for each unclosed "<" is bounded. Hostile or broken HTML (thousands of unclosed
 * comments, tags or quotes) must not stall the server.
 */
/** Drops each open…close span; an unclosed one drops the rest (as a browser would hide it). */
function dropSpans(s: string, open: string, close: string): string {
  const low = s.toLowerCase(); let out = "", at = 0;
  for (let i = low.indexOf(open, at); i >= 0; i = low.indexOf(open, at)) {
    out += s.slice(at, i);
    const j = low.indexOf(close, i + open.length);
    if (j < 0) return out;
    at = j + close.length;
  }
  return out + s.slice(at);
}
/** Drops <tag …>…</tag> for these tags (head, style, script…); an unclosed one drops the rest. */
function dropElements(s: string, tags: string[]): string {
  for (const t of tags) {
    const low = s.toLowerCase(); let out = "", at = 0;
    for (let i = low.indexOf(`<${t}`, at); i >= 0; i = low.indexOf(`<${t}`, at)) {
      if (/[a-z0-9-]/.test(low[i + t.length + 1] ?? "")) { out += s.slice(at, i + 1); at = i + 1; continue; }   // <header> is not <head>
      out += s.slice(at, i);
      const j = low.indexOf(`</${t}`, i), k = j < 0 ? -1 : low.indexOf(">", j);
      if (k < 0) { s = out; at = -1; break; }
      at = k + 1;
    }
    if (at >= 0) s = out + s.slice(at);
  }
  return s;
}
const HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|max-height\s*:\s*0(?:px)?\s*(?:;|$)|visibility\s*:\s*hidden)/i;
/** Hidden preheaders: an element styled display:none / max-height:0 / visibility:hidden, up to its first close tag. */
function dropHidden(s: string): string {
  const low = s.toLowerCase(), cut: [number, number][] = [], next: Record<string, number> = {};
  for (const m of s.matchAll(/<(div|span|p|td|table)\b([^<>]{0,2000})>/gi)) {
    if (cut.length && m.index! < cut[cut.length - 1]![1]) continue;
    const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]!);
    if (!style || !HIDDEN.test(style[1] ?? style[2] ?? "")) continue;
    const tag = m[1]!.toLowerCase(), from = m.index! + m[0].length;
    if (next[tag] === undefined || (next[tag] >= 0 && next[tag] < from)) next[tag] = low.indexOf(`</${tag}`, from);   // one scan per close, not per opener
    const j = next[tag]!, k = j < 0 ? -1 : low.indexOf(">", j);
    if (k >= 0) cut.push([m.index!, k + 1]);
  }
  let out = "", at = 0;
  for (const [a, b] of cut) { out += s.slice(at, a); at = b; }
  return out + s.slice(at);
}

/** <a href="https://…">label</a> → "label \u0001url\u0002" (one pass, bounded: an anchor's label is at most 1,500 chars). */
function links(s: string): string {
  const low = s.toLowerCase(); let out = "", at = 0, end = -2;
  for (const m of s.matchAll(/<a\b([^<>]{0,2000})>/gi)) {
    if (m.index! < at) continue;
    // The next "</a" is searched again only once passed, so many unclosed anchors cost one scan, not one each.
    if (end !== -1 && end < m.index! + m[0].length) end = low.indexOf("</a", m.index! + m[0].length);
    if (end < 0) break;
    const close = low.indexOf(">", end);
    if (close < 0 || end - (m.index! + m[0].length) > 1500) continue;               // no close nearby: leave it to the tag strip
    const attr = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[1]!);
    const href = decodeEntities((attr?.[1] ?? attr?.[2] ?? attr?.[3] ?? "").trim());
    const label = s.slice(m.index! + m[0].length, end).replace(/<[^<>]{0,2000}>/g, " ").replace(/\s+/g, " ").trim(), shown = decodeEntities(label);
    const link = `${L0}${href.replace(/&/g, "&amp;")}${L1}`;
    out += s.slice(at, m.index!) + (!/^https?:\/\//i.test(href) ? label : !shown ? "" : shown === href || /^(?:https?:\/\/|www\.)/i.test(shown) ? link : `${label} ${link}`);
    at = close + 1;
  }
  return out + s.slice(at);
}

/** HTML → readable plain text, keeping structure and http(s) links. */
export function htmlToText(html: string): string {
  let s = dropHidden(dropElements(dropSpans(dropSpans(html, "<!--", "-->"), "<![", "]>"), ["head", "style", "script", "title", "noscript"]));
  // Links: the label keeps its entities (decoded once, at the end, with everything else); the href is decoded here and
  // re-escaped so that final pass cannot decode it twice.
  s = links(s);
  // Source line breaks are only whitespace in HTML; the tags say where lines end.
  s = s.replace(/\s+/g, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<hr\b[^<>]{0,2000}>/gi, "\n").replace(PARA_END, "\n\n").replace(LINE_END, "\n").replace(/<li\b[^<>]{0,2000}>/gi, "\n• ")
    .replace(/<\/t[dh]\s*>/gi, " ").replace(/<[^<>]{0,2000}>/g, "");
  return tidy(decodeEntities(s))
    .replace(new RegExp(`${L0}([^${L1}]*)${L1}`, "g"), "<$1>");
}

/** Line-level clean-up for both paths: zero-width padding gone, spaces collapsed per line, at most one blank line. */
export function tidy(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/[͏​-‍⁠﻿­]/g, "").replace(/ /g, " ")
    .split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// A tag name followed by space, "/" or ">" — so "<p.jones@x.com>" in a quoted reply is not mistaken for markup.
const LOOKS_HTML = /<!--|<\/?(?:html|body|div|p|br|table|td|span|a|img|style)(?=[\s/>])[^<>]{0,500}>/i;
/** The whole readable body of a message payload (uncapped; the caller caps and says so). */
export function readableBody(payload: ReadablePart | undefined): string {
  const plain = find(payload, "text/plain"), html = find(payload, "text/html");
  const p = plain ? decodePart(plain) : "";
  if (p.trim() && !LOOKS_HTML.test(p)) return tidy(decodeEntities(p));      // some senders put entities ("&euro;45") in plain text
  if (html) return htmlToText(decodePart(html));
  return p ? htmlToText(p) : "";
}

const HTML_CAP = 300_000;
// Elements that run, embed, submit or redirect; dropped with their content. Styles stay (formatting); remote loads are
// blocked by the page's policy anyway.
const ACTIVE = ["script", "noscript", "iframe", "frameset", "object", "applet", "form", "title", "template"];
// Tags that never close (release 101): dropped on their own. Dropping them "with their content" looked for a closing
// tag that never comes and cut the whole email after the first <meta>, so the reader showed a blank page.
// Quote-aware (a ">" or "<" inside a quoted value does not end the tag) and repeated until nothing changes, so a tag
// rebuilt by removing an inner one ("<me<meta>ta …>") goes too; one left without its ">" cuts the rest (review of 101).
const VOID = /<(?:meta|link|base|embed|frame)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
const VOID_OPEN = /<(?:meta|link|base|embed|frame)\b/i;
function dropVoid(s: string): string {
  for (let i = 0; i < 20; i++) { const t = s.replace(VOID, ""); if (t === s) break; s = t; }
  const left = s.search(VOID_OPEN);
  return left < 0 ? s : s.slice(0, left);
}
/** The message's HTML part, made inert, or null (no HTML part, or larger than the reader shows: the text is used). */
export function readableHtml(payload: ReadablePart | undefined): string | null {
  const part = find(payload, "text/html"); if (!part) return null;
  const raw = decodePart(part); if (raw.length > HTML_CAP) return null;
  let s = dropElements(dropVoid(dropSpans(raw, "<!--", "-->")), ACTIVE);
  s = s.replace(/<\/?(?:frameset|frame|input|button|select|textarea|option)\b[^<>]{0,2000}>/gi, "")
    .replace(/\s(?:on[a-z]+|formaction|srcdoc|ping)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(\s(?:href|src|background|action|xlink:href|poster)\s*=\s*["']?)\s*(?:javascript|vbscript|data:text\/html)[^"'\s>]*/gi, "$1#");
  return s;
}

/** "A <a@x>, \"Doe, Jo\" <j@y>" → ["a@x", "j@y"]: commas inside quoted names do not split an address. */
export function addressList(raw: string): string[] {
  return (raw.match(/(?:"[^"]*"|[^,"])+/g) ?? [])
    .map((a) => (/<([^>]+)>/.exec(a)?.[1] ?? a).trim().toLowerCase()).filter((a) => a.includes("@"));
}
