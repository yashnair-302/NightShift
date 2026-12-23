/** What the pages of the app need beside the style of every page. */
export const APP_STYLE = `
main { padding-top: 1rem; }
main h1 { font-size: 1.35rem; color: var(--text); }
section[data-block]:empty { display: none; }
section[data-block="head"] h1 { font-size: 1rem; color: var(--quiet); }
.buttons { display: flex; flex-wrap: wrap; gap: 0.6rem; margin: 0.75rem 0; }
button { font: inherit; font-weight: 600; min-height: 2.75rem; padding: 0.5rem 1rem; border: 2px solid var(--accent); border-radius: 0.4rem; background: var(--page); color: var(--accent); cursor: pointer; }
button:hover:not(:disabled) { background: var(--accent); color: var(--on-accent); }
button:disabled { border-color: var(--line); color: var(--quiet); cursor: not-allowed; }
button:focus-visible, input:focus-visible, select:focus-visible, .log:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
input, select { font: inherit; min-height: 2.75rem; max-width: 100%; padding: 0.4rem 0.6rem; border: 1px solid var(--quiet); border-radius: 0.4rem; background: var(--page); color: var(--text); }
input[type="text"] { width: 28rem; }
label { display: block; font-weight: 600; margin: 0.5rem 0 0.25rem; }
.said { position: sticky; top: 0; z-index: 1; max-width: 54rem; margin: 0 auto; padding: 0 1rem; background: var(--page); }
.said:not(:empty) { padding: 0.75rem 1rem; border-bottom: 2px solid var(--accent); font-weight: 600; }
#closed { max-width: 52rem; margin: 1rem auto; }
.log { max-height: 24rem; overflow: auto; list-style: none; padding: 0.75rem; background: var(--soft); border-radius: 0.4rem; font-size: 0.9rem; }
dialog { max-width: 32rem; border: 1px solid var(--line); border-radius: 0.5rem; padding: 1.25rem; background: var(--page); color: var(--text); }
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
.changed { color: var(--unsure); font-weight: 600; }
`;
