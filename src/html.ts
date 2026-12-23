import { createHash } from "node:crypto";
import { PAGE_STYLE } from "./page-style.ts";

/** Text that is HTML already. Only this file makes one, so everything else is escaped. */
export class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

type Part = Html | string | number | readonly Part[];

const SPECIAL = new Map([["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"], ["`", "&#96;"]]);

/** The one place where text becomes HTML, for the inside of an element and of a quoted attribute. */
export const escapeHtml = (text: string): string => text.replaceAll(/[&<>"'`]/g, (character) => SPECIAL.get(character)!);

function render(part: Part): string {
  if (part instanceof Html) {
    return part.text;
  }
  return typeof part === "string" || typeof part === "number" ? escapeHtml(String(part)) : part.map(render).join("");
}

/** A template whose values are all escaped, unless they are HTML from this function. */
export const html = (strings: TemplateStringsArray, ...values: Part[]): Html =>
  new Html(strings.map((text, index) => `${text}${render(values[index] ?? "")}`).join(""));

export const NOTHING = html``;

const ALLOWED = ["https://github.com/", "https://sonarcloud.io/"];

function allowedAddress(address: string): string | undefined {
  try {
    const { href } = new URL(address);
    return ALLOWED.some((start) => href.startsWith(start)) ? href : undefined;
  } catch {
    return undefined;
  }
}

/** A link to GitHub or SonarQube Cloud. Any other address gives only the label. */
export function link(address: string, label: string, kind: "plain" | "button" = "plain"): Html {
  const href = allowedAddress(address);
  return href === undefined ? html`${label}` : html`<a class="${kind}" href="${href}" rel="noreferrer">${label}</a>`;
}

export const REPORT_PAGE = "report.html";
export const INDEX_PAGE = "index.html";

export const linkToIndex = (label: string): Html => html`<a class="plain" href="../${INDEX_PAGE}">${label}</a>`;

/** The places in a shift's page that something links to. */
export type SectionId = "ready" | "look" | "not-yet" | "close" | "wrong" | "numbers";

/** A box with one number, which leads to its section on the same page. */
export const numberBox = (section: SectionId, value: string, label: string): Html =>
  html`<li><a href="#${section}"><strong>${value}</strong> ${label}</a></li>`;

/** The folder is a name that `shift-folders.ts` accepted: digits, dashes and a T. */
export const linkToShift = (folder: string, label: string): Html => html`<a class="plain" href="${folder}/${REPORT_PAGE}">${label}</a>`;

/** The same from the page of another shift. */
export const linkToOtherShift = (folder: string, label: string): Html => html`<a class="plain" href="../${folder}/${REPORT_PAGE}">${label}</a>`;

/** Folded away. It opens without a script. */
export const details = (summary: string, body: Html): Html => html`<details><summary>${summary}</summary>${body}</details>`;

/** A whole page. Its policy allows its own style sheet by hash, and no script and no request at all. */
export function writePage(title: string, body: Html): string {
  const hash = createHash("sha256").update(PAGE_STYLE).digest("base64");
  const policy = `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`;
  return `${html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${new Html(policy)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${new Html(PAGE_STYLE)}</style>
</head>
<body>
${body}
</body>
</html>`.text}\n`;
}
