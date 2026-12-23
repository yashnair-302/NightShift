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

/** The same on the pages that the app shows. */
export const linkToAppShift = (folder: string, label: string): Html => html`<a class="plain" href="/shift/${folder}">${label}</a>`;
export const linkToStart = (label: string): Html => html`<a class="plain" href="/">${label}</a>`;

export interface ButtonPlan {
  label: string;
  /** The action and what it takes. The app checks all of it again. */
  action: string;
  values?: Readonly<Record<string, string>>;
  /** Why it cannot be used now. Then it is switched off, and this is shown. */
  whyNot?: string | undefined;
  /** The id of an input field whose text goes along as `value`. */
  field?: string;
}

/** Some buttons in a row, with each reason why one is off said once below them. */
export function buttons(plans: readonly ButtonPlan[]): Html {
  const reasons = [...new Set(plans.flatMap(({ whyNot }) => whyNot ?? []))];
  return html`<div class="buttons">${plans.map(({ label, action, values = {}, whyNot, field }) => html`<button type="button" data-do="${action}" data-values="${JSON.stringify(values)}"${
    field === undefined ? NOTHING : html` data-field="${field}"`}${whyNot === undefined ? NOTHING : html` disabled`}>${label}</button>`)}</div>${
    reasons.map((reason) => html`<p class="quiet">${reason}</p>`)}`;
}

/** "20 seconds ago", which the page counts on by itself. Without the script it is the time. */
export const ago = (time: string, clock: string): Html => html`<time datetime="${time}" data-ago="${time}">at ${clock}</time>`;

/** Folded away. It opens without a script. */
export const details = (summary: string, body: Html): Html => html`<details><summary>${summary}</summary>${body}</details>`;

/** One piece of a page of the app, which can change without the others. */
export interface Block {
  id: string;
  /** Changes with every change of the piece. */
  hash: string;
  text: string;
}

export function blockOf(id: string, body: Html): Block {
  return { id, hash: createHash("sha256").update(body.text).digest("hex").slice(0, 16), text: body.text };
}

const writeBlock = ({ id, hash, text }: Block): Html => html`<section data-block="${id}" data-hash="${hash}">${new Html(text)}</section>`;

/** Only the app's own files and requests to itself. It goes along as a header, and nothing in the page is inline. */
export const APP_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A page of the app. `secret` is new at each start and is in no saved file. `view` names the page for its updates. */
export function writeAppPage({ title, view, secret, blocks }: { title: string; view: string; secret: string; blocks: readonly Block[] }): string {
  return `${html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="nightshift-secret" content="${secret}">
<title>${title}</title>
<link rel="stylesheet" href="/app.css">
<script type="module" src="/app.js"></script>
</head>
<body data-view="${view}">
<p id="closed" class="note" role="alert" hidden></p>
<div id="said" class="said" role="status"></div>
<main id="blocks">${blocks.map(writeBlock)}</main>
<dialog id="ask" aria-labelledby="question"><p id="question"></p><div class="buttons"><button type="button" id="yes">Yes</button><button type="button" id="no">No</button></div></dialog>
<noscript><p>The buttons need JavaScript. The saved reports in the folder "runs" work without it.</p></noscript>
</body>
</html>`.text}\n`;
}

/** Changes our own fixed sentences, for the pages of the app. */
export const reword = (body: Html, words: readonly (readonly [string, string])[]): Html =>
  new Html(words.reduce((text, [from, to]) => text.replaceAll(escapeHtml(from), () => escapeHtml(to)), body.text));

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
