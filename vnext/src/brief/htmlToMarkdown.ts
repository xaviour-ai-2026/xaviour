/**
 * HTML email body to clean Markdown (Brief wiring, plan rule R1, 16 Nov 2026).
 * Why: most consequential mail is HTML. Flattening it to plain text loses what a person would notice (a bold warning,
 * a table of amounts, which words are the link), and leaving it as HTML feeds the model wrappers, styles and tracking
 * pixels. Markdown keeps the structure in a form the model reads well.
 * Kept: headings, bold and italic, bullet and numbered lists, tables (one row per line), and links as
 * [text](site) with only the site, never the full address (addresses carry tracking tokens and personal ids).
 * Dropped: scripts, styles, head, comments, images (including tracking pixels) and hidden preheader blocks.
 * Our own small converter on purpose: no new dependency. It is a reader for mail, not a general HTML parser, and it
 * never fetches anything. Run it BEFORE pseudonymizing, so masking sees the same text the model will.
 */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", euro: "€", pound: "£", copy: "©", reg: "®", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", zwnj: "", zwj: "" };
const decode = (s: string): string => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
/** The site a link points to, without path or query: enough for the model, and nothing that identifies the reader. */
const site = (href: string): string => { const m = /^(?:https?:)?\/\/([^/?#\s"']+)/i.exec(href.trim()); return m ? m[1].replace(/^www\./, "").toLowerCase() : /^mailto:/i.test(href) ? "email" : ""; };
const inline = (s: string): string => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

export function htmlToMarkdown(html: string): string {
  let t = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, "")
    // Hidden preheader text is written for the inbox preview, not the reader; it is usually marketing filler.
    .replace(/<(div|span|p|td)\b[^>]*style\s*=\s*["'][^"']*(display\s*:\s*none|max-height\s*:\s*0|font-size\s*:\s*0)[^"']*["'][^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<img\b[^>]*>/gi, "");
  // Links first, so the anchor's words survive when the tags around them are removed.
  t = t.replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, text: string) => { const words = inline(text), s = site(href); return !words ? "" : s ? `[${words}](${s})` : words; });
  t = t.replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _tag, x: string) => (inline(x) ? `**${inline(x)}**` : ""));
  t = t.replace(/<(i|em)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_m, _tag, x: string) => (inline(x) ? `*${inline(x)}*` : ""));
  t = t.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, n: string, x: string) => `\n\n${"#".repeat(Math.min(3, Number(n)))} ${inline(x)}\n\n`);
  // A table row becomes one line with its cells separated by bars; layout tables with one cell collapse to plain text.
  t = t.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi, (_m, row: string) => { const cells = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi)].map((c) => c[1]); return cells.length > 1 && !cells.some((c) => /<(table|tr)\b/i.test(c)) ? `\n| ${cells.map(inline).join(" | ")} |\n` : `\n${cells.join("\n")}\n`; });
  t = t.replace(/<li\b[^>]*>/gi, "\n- ").replace(/<\/(p|div|li|ul|ol|table|blockquote|section|article|header|footer)\s*>/gi, "\n").replace(/<br\s*\/?>/gi, "\n").replace(/<hr\b[^>]*>/gi, "\n---\n");
  t = decode(t.replace(/<[^>]+>/g, " "));
  // Tidy: no trailing spaces, no rows that are only bars, at most one blank line in a row.
  const lines = t.replace(/[ \t\u00a0\u200b\u200c\ufeff\u034f]+/g, " ").split("\n").map((l) => l.trim()).filter((l) => !/^\|[\s|]*\|$/.test(l));
  // Rows of one table, and items of one list, belong on consecutive lines: drop the blank lines the markup left between them.
  const same = (a: string | undefined, b: string | undefined) => !!a && !!b && ((a[0] === "|" && b[0] === "|") || (a.startsWith("- ") && b.startsWith("- ")));
  const kept = lines.filter((l, n) => l !== "" || !same(lines.slice(0, n).reverse().find((x) => x !== ""), lines.slice(n + 1).find((x) => x !== "")));
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
