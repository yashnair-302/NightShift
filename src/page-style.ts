/** The style of every page. It must stay without outside files. The page's policy names it by its hash. */
export const PAGE_STYLE = `
:root { color-scheme: light dark; --page: #ffffff; --soft: #f3f4f6; --text: #1b1d21; --quiet: #4d545e; --line: #c9ced6; --accent: #0b57d0; --on-accent: #ffffff; --good: #17692f; --bad: #b3261e; --unsure: #855000; }
@media (prefers-color-scheme: dark) {
  :root { --page: #15171b; --soft: #20242a; --text: #e9ebee; --quiet: #b4bbc5; --line: #454c57; --accent: #9ac0ff; --on-accent: #10131a; --good: #7fdc9b; --bad: #ffb4ab; --unsure: #f3c56b; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--text); font: 1rem/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; overflow-wrap: anywhere; }
header, main, footer { max-width: 54rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1rem; font-weight: 600; color: var(--quiet); margin: 0.5rem 0; }
h2 { font-size: 1.35rem; line-height: 1.3; margin: 3rem 0 0.75rem; }
header { padding-bottom: 0; }
main { padding-top: 0; }
main > h2:first-child { margin-top: 1.5rem; }
h3 { font-size: 1.1rem; margin: 2rem 0 0.25rem; }
h4 { font-size: 1.05rem; line-height: 1.4; margin: 0 0 0.5rem; }
p, ul, ol { margin: 0.5rem 0; }
ul, ol { padding-left: 1.5rem; }
li { margin: 0.35rem 0; }
a { color: var(--accent); }
.boxes { list-style: none; padding: 0; margin: 1rem 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.6rem; }
.boxes li { margin: 0; }
.boxes a { display: block; height: 100%; padding: 0.6rem 0.75rem; border: 1px solid var(--line); border-radius: 0.5rem; font-size: 0.9rem; line-height: 1.35; text-decoration: none; }
.boxes a:hover { border-color: var(--accent); text-decoration: underline; }
.boxes strong { display: block; color: var(--text); font-size: 1.5rem; line-height: 1.3; }
a:focus-visible, summary:focus-visible, .scroll:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; border-radius: 2px; }
.answer { font-size: 1.5rem; line-height: 1.35; font-weight: 600; margin: 0.5rem 0 1rem; }
.quiet { color: var(--quiet); }
.note { border: 2px solid var(--unsure); border-radius: 0.5rem; padding: 0.6rem 0.9rem; font-weight: 600; }
.steps { font-size: 1.1rem; }
.cards, .plain-list { list-style: none; padding: 0; }
.card { border: 1px solid var(--line); border-radius: 0.5rem; padding: 1rem; margin: 1rem 0; }
.card h2 { margin-top: 0; }
.place { color: var(--quiet); font-size: 0.9rem; margin: 0 0 0.25rem; }
.checks { list-style: none; padding: 0; display: grid; gap: 0.1rem 1.25rem; font-size: 0.95rem; }
.checks li { margin: 0; }
.good { color: var(--good); }
.bad { color: var(--bad); }
.unsure { color: var(--unsure); }
@media (min-width: 48rem) {
  .boxes { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .checks { grid-template-columns: repeat(4, auto); justify-content: start; }
}
.sign { display: inline-block; width: 1.4em; font-weight: 700; }
a.button { display: inline-block; background: var(--accent); color: var(--on-accent); text-decoration: none; font-weight: 600; padding: 0.55rem 1rem; border-radius: 0.4rem; margin: 0.5rem 0; }
summary { cursor: pointer; padding: 0.4rem 0; }
pre { white-space: pre-wrap; background: var(--soft); padding: 0.75rem; border-radius: 0.4rem; font-size: 0.875rem; }
blockquote { margin: 0.75rem 0; padding-left: 1rem; border-left: 3px solid var(--line); }
.story { list-style: none; padding: 0; margin: 1.5rem 0 0; }
.story > li { border-top: 1px solid var(--line); padding: 0.75rem 0; margin: 0; }
.story h3 { font-size: 1rem; margin: 0.15rem 0; }
.story p { margin: 0.25rem 0; }
.story ol { list-style: none; padding: 0; font-size: 0.95rem; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; overflow-wrap: normal; }
th, td { text-align: left; vertical-align: top; padding: 0.4rem 0.75rem 0.4rem 0; border-bottom: 1px solid var(--line); }
caption { text-align: left; color: var(--quiet); padding-bottom: 0.4rem; }
svg { display: block; width: 100%; height: 8.5rem; margin: 0.75rem 0 0; }
svg text { fill: var(--text); font-size: 0.8rem; }
svg .track { fill: var(--soft); }
svg .job { fill: var(--accent); }
svg .parked { fill: var(--unsure); }
svg .still { fill: var(--quiet); }
svg.key { display: inline-block; width: 1.5rem; height: 16px; margin: 0 0.4rem 0 0; vertical-align: -2px; }
svg.key:not(:first-child) { margin-left: 1rem; }
.ends { display: flex; justify-content: space-between; color: var(--quiet); font-size: 0.9rem; }
@media print {
  :root { --page: #ffffff; --soft: #ffffff; --text: #000000; --quiet: #333333; --line: #888888; --accent: #000000; --on-accent: #ffffff; --good: #000000; --bad: #000000; --unsure: #000000; }
  body { font-size: 10.5pt; }
  .card, tr, svg, .story li { break-inside: avoid; }
  a.button { background: none; color: #000000; border: 1px solid #000000; }
  a.button::after { content: " (" attr(href) ")"; font-weight: 400; }
  details::details-content { content-visibility: visible; block-size: auto; }
}
`;
