/*
 * The one script of the app's pages. It is served as it is, so it is written in the JavaScript that browsers know. It asks the app every
 * few seconds for the newest pieces of its page and puts in only those that changed. The app escapes everything before it sends it.
 */
export const APP_SCRIPT = `
const EVERY_MS = 3000;
const CLOSED = "NightShift was closed, so this page is not up to date and its buttons do nothing. To open it again, double-click NightShift.";
const CHANGED = "This has just changed. Move away from it to see the newest state.";
const find = (id) => document.getElementById(id);
const secret = document.querySelector('meta[name="nightshift-secret"]').content;
const view = document.body.dataset.view;
const blocks = find("blocks");
let misses = 0;
let isClosed = false;
let isBusy = false;
let isAsking = false;
let busyUntil = 0;
let question;
let log = { last: 0, shift: "" };

const say = (text) => { find("said").textContent = text; };

/** Times such as "20 seconds ago" go on by themselves. A screen reader does not hear them. */
export const agoText = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return seconds === 1 ? "1 second ago" : seconds + " seconds ago";
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return minutes === 1 ? "1 minute ago" : minutes + " minutes ago";
  return Math.round(minutes / 60) + " hours ago";
};
const countTimes = () => {
  for (const time of document.querySelectorAll("[data-ago]")) {
    const text = agoText(Date.now() - Date.parse(time.dataset.ago));
    if (time.textContent !== text) time.textContent = text;
  }
};

const close = () => {
  isClosed = true;
  find("closed").textContent = CLOSED;
  find("closed").hidden = false;
  for (const button of document.querySelectorAll("button")) button.disabled = true;
};

/** Whether the user reads or uses this piece right now, so that nothing in it may change without a word. */
const isInUse = (section) => section.contains(document.activeElement) && document.activeElement.matches("button, input, select")
  || section.querySelector("button:hover") !== null;

const openOnes = (section) => [...section.querySelectorAll("details")].map((one) => one.open ? one.querySelector("summary").textContent : undefined);

/** After a press the piece changes under the mouse, because the user wanted that. Then the focus stays in it. */
const fillPressed = (section, block) => {
  const button = document.activeElement;
  const wasInside = section.contains(button);
  const action = button?.dataset?.do;
  fill(section, block);
  if (!wasInside) return;
  const next = [...section.querySelectorAll("button")].find((one) => one.dataset.do === action && !one.disabled);
  section.tabIndex = -1;
  (next ?? section).focus({ preventScroll: true });
};

const fill = (section, block) => {
  const open = new Set(openOnes(section).filter((name) => name !== undefined));
  const inputs = new Map([...section.querySelectorAll("input, select")].map((input) => [input.id, input.value]));
  section.innerHTML = block.text;
  section.dataset.hash = block.hash;
  for (const one of section.querySelectorAll("details")) one.open = open.has(one.querySelector("summary").textContent);
  for (const input of section.querySelectorAll("input, select")) if (inputs.has(input.id) && input.dataset.fixed === undefined) input.value = inputs.get(input.id);
};

const warn = (section) => {
  if (section.querySelector(".changed") !== null) return;
  for (const button of section.querySelectorAll("button")) button.setAttribute("aria-disabled", "true");
  const note = document.createElement("p");
  note.className = "changed";
  note.textContent = CHANGED;
  section.append(note);
};

/** Puts in the pieces that changed. What the user reads stays at its place on the screen. */
export const update = (wanted) => {
  const known = new Map([...blocks.children].map((section) => [section.dataset.block, section]));
  const anchor = [...blocks.children].find((section) => section.getBoundingClientRect().bottom > 0);
  const before = anchor === undefined ? 0 : anchor.getBoundingClientRect().top;
  let previous = null;
  const ids = new Set(wanted.map(({ id }) => id));
  for (const [id, section] of known) {
    if (!ids.has(id)) { if (isInUse(section) && section.dataset.hash !== "pressed") warn(section); else section.remove(); }
  }
  for (const block of wanted) {
    let section = known.get(block.id);
    if (section === undefined) {
      section = document.createElement("section");
      section.dataset.block = block.id;
      fill(section, block);
    } else if (section.dataset.hash === "pressed") {
      if (!isBusy) fillPressed(section, block);
    } else if (section.dataset.hash !== block.hash || section.querySelector(".changed") !== null) {
      if (isInUse(section)) warn(section); else fill(section, block);
    }
    // The log keeps its lines and its open state, whatever comes before it.
    let place = previous === null ? blocks.firstChild : previous.nextSibling;
    while (place !== null && place !== section && !ids.has(place.dataset.block)) place = place.nextSibling;
    if (place !== section) blocks.insertBefore(section, place);
    previous = section;
  }
  if (anchor !== undefined && anchor.isConnected && before < 0) scrollBy(0, anchor.getBoundingClientRect().top - before);
  countTimes();
};

const ask = async (path, options = {}) => {
  const response = await fetch(path, { ...options, headers: { ...options.headers, "x-nightshift-secret": secret } });
  if (response.status === 403) close();
  return response;
};

const readLog = async () => {
  const details = find("log");
  if (details === null || !details.open) return;
  const response = await ask("/log?after=" + log.last);
  if (!response.ok) return;
  const { last, lines, shift } = await response.json();
  const list = find("lines");
  if (list === null) return;
  if (shift !== log.shift || list.childElementCount === 0) list.replaceChildren();
  const isAtEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  for (const line of lines) {
    const item = document.createElement("li");
    item.textContent = line;
    list.append(item);
  }
  while (list.childElementCount > 500) list.firstElementChild.remove();
  if (isAtEnd) list.scrollTop = list.scrollHeight;
  log = { last, shift };
};

export const refresh = async (isBack = false) => {
  if (isClosed || isAsking || document.hidden) return;
  isAsking = true;
  try {
    const response = await ask("/state?view=" + encodeURIComponent(view) + (isBack ? "&back=1" : ""));
    if (response.ok) update((await response.json()).blocks);
    misses = 0;
    await readLog();
  } catch {
    misses += 1;
    if (misses >= 2) close();
  } finally {
    isAsking = false;
  }
};

const send = async (action, values) => {
  if (isBusy || isClosed) return;
  isBusy = true;
  say("One moment.");
  try {
    const response = await ask("/do/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(values) });
    const reply = await response.json();
    if (reply.go !== undefined) { location.assign(reply.go); return; }
    if (reply.ask !== undefined) {
      say("");
      question = { action, values: reply.values };
      find("question").textContent = reply.ask;
      find("ask").showModal();
    } else if (!isClosed) {
      say(reply.said);
    }
    if (action === "close-app" && response.ok) { close(); find("closed").textContent = reply.said; say(""); }
  } catch {
    close();
  } finally {
    isBusy = false;
    // The second half of a double click must not press whatever is there now.
    busyUntil = Date.now() + 600;
  }
  await refresh();
};

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button === null) return;
  if (button.id === "yes" || button.id === "no") {
    find("ask").close();
    if (button.id === "yes" && question !== undefined) void send(question.action, question.values);
    question = undefined;
    return;
  }
  if (button.dataset.do === undefined || button.disabled || isBusy || Date.now() < busyUntil || button.getAttribute("aria-disabled") === "true") return;
  const values = JSON.parse(button.dataset.values);
  for (const id of (button.dataset.field ?? "").split(" ").filter((name) => name !== "")) values[id === "until" ? "value" : id] = find(id)?.value ?? "";
  // Off at once, so that a double click does a thing once. The next look at the state switches it on again if it can be used.
  button.disabled = true;
  button.closest("section").dataset.hash = "pressed";
  void send(button.dataset.do, values);
});
document.addEventListener("toggle", (event) => { if (event.target.id === "log" && event.target.open) { log = { last: 0, shift: "" }; find("lines").replaceChildren(); void readLog().catch(() => {}); } }, true);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(true); });
setInterval(() => void refresh(), EVERY_MS);
setInterval(countTimes, 1000);
countTimes();
`;
