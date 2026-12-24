// Takes the words out of the HTML that emails and messages arrive in. Anyone can send that HTML,
// so it is read in one pass: pattern matching over it could stall the server for minutes.
import { Tokenizer } from "htmlparser2";

/** More HTML than this is not read; far less text than this is kept. */
const MAX_HTML = 2_000_000;
/** What these hold is not part of the message. */
const HIDDEN = new Set(["head", "style", "script", "title"]);

/** The text of `html`, with `separator` wherever a line break or one of the `blocks` ends. */
function textOf(html: string, blocks: Set<string>, separator: string): string {
  const input = html.slice(0, MAX_HTML);
  const out: string[] = [];
  let tag = "";
  let hidden = "";
  const name = (start: number, end: number) => input.slice(start, end).toLowerCase();
  const ignore = () => {};
  const tokenizer = new Tokenizer(
    {},
    {
      ontext: (start, end) => {
        if (!hidden) out.push(input.slice(start, end));
      },
      ontextentity: (codepoint) => {
        if (!hidden) out.push(String.fromCodePoint(codepoint));
      },
      onopentagname: (start, end) => {
        tag = name(start, end);
        // A head that was never closed ends where the body starts.
        if (tag === "body") hidden = "";
        if (tag === "br" && !hidden) out.push(separator);
      },
      onopentagend: () => {
        if (!hidden && HIDDEN.has(tag)) hidden = tag;
      },
      onclosetag: (start, end) => {
        const closed = name(start, end);
        if (closed === hidden) hidden = "";
        else if (!hidden && blocks.has(closed)) out.push(separator);
      },
      onattribdata: ignore,
      onattribentity: ignore,
      onattribend: ignore,
      onattribname: ignore,
      oncdata: ignore,
      oncomment: ignore,
      ondeclaration: ignore,
      onend: ignore,
      onprocessinginstruction: ignore,
      onselfclosingtag: ignore,
    },
  );
  tokenizer.write(input);
  tokenizer.end();
  return out.join("");
}

const INLINE_BREAKS = new Set(["p", "div", "li"]);
const LINE_BREAKS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);
const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** A message's words on one line. Teams sends most messages as HTML. */
export function plainText(content = "", type = "html"): string {
  return type === "html" ? squash(textOf(content, INLINE_BREAKS, " ")) : content.trim();
}

/** An email's words, keeping one line for each paragraph. */
export function emailText(body?: { contentType?: string; content?: string }): string {
  const content = body?.content ?? "";
  if (body?.contentType?.toLowerCase() !== "html") return content.trim();
  return textOf(content, LINE_BREAKS, "\n").split("\n").map(squash).filter(Boolean).join("\n");
}
