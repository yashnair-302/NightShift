/*
 * Turns what the crew noted for a developer into one or two sentences for someone who does not program. The pages and the
 * GitHub issue show only these. A text that is not recognised never comes out of here: it gets a general sentence instead.
 */
import { updatesOf, type Job } from "./job.ts";
import { findUsageLimit, isServiceTrouble, isSetupTrouble } from "./outcome.ts";
import { oneLine } from "./text.ts";

/** What went on when the reason was noted. It chooses the general sentence. */
export type Place =
  | "change" | "tests" | "review" | "push" | "checks" | "pull request" | "scout" | "left out" | "again" | "repeated tests" | "pause" | "shift" | "job";

const DETAILS = "The technical details are in report.md.";

const GENERAL: Record<Place, string> = {
  change: `Something went wrong while the change was made. ${DETAILS}`,
  tests: `Something went wrong while the tests ran. ${DETAILS}`,
  review: `Something went wrong while the change was reviewed. ${DETAILS}`,
  push: `Something went wrong while the change was sent to GitHub. ${DETAILS}`,
  checks: `Something went wrong while the pull request was checked. ${DETAILS}`,
  "pull request": `Something about this pull request needs a look. ${DETAILS}`,
  scout: `Something went wrong while NightShift looked for work. ${DETAILS}`,
  "left out": `NightShift had a reason to leave this out that has no simple words here. ${DETAILS}`,
  again: `Something kept this work from being done again. ${DETAILS}`,
  "repeated tests": `Something kept the repeated test runs from giving a result. ${DETAILS}`,
  pause: `NightShift had to wait for something that it needs. ${DETAILS}`,
  shift: `Something went wrong during the shift. ${DETAILS}`,
  job: `Something went wrong during this work. ${DETAILS}`,
};

/* Text that no page may show. */

/** In small letters. */
const RAW_PARTS = [
  "`", "<", ">", "{", "}", "\\", "|", "--", "://", "www.", "node_modules", "npm err", "exit code", "exited with", "error code", "stack trace", "eresolve",
  "permission_fail", "nosonar",
];
const HIDDEN = /[\p{Cc}\p{Cf}]/u;
const JOB_ID = /\b(?:debt|deps)-[a-z0-9]/i;
const FILE_ENDS = new Set([
  "js", "cjs", "mjs", "jsx", "ts", "cts", "mts", "tsx", "json", "yml", "yaml", "md", "py", "html", "css", "sh", "toml", "xml", "lock", "properties", "log", "cfg", "ini",
]);
const IDENTIFIER = /[a-z][A-Z]|[A-Za-z0-9][_(][A-Za-z0-9)]|=/;
const OWN_NAMES = ["GitHub", "SonarQube", "NightShift", "TypeScript", "JavaScript"];
const TOOLS = new Set([
  "npm", "npx", "tsc", "jest", "vitest", "eslint", "babel", "webpack", "docker", "git", "tirion", "claude", "skeptic", "babysitter",
]);
const LONGEST_SIMPLE = 200;
const LONGEST_NAME = 120;

/** Whether a word looks like the id of a commit. */
const isHash = (word: string): boolean =>
  word.length >= 7 && word.length <= 64 && /^[0-9a-f]+$/i.test(word) && ((/\d/.test(word) && /[a-f]/i.test(word)) || word.length >= 40);

/** Whether a name or a title holds raw output, a job id or a commit. A file name alone is fine. */
function isRaw(text: string): boolean {
  const small = text.toLowerCase();
  return RAW_PARTS.some((part) => small.includes(part)) || HIDDEN.test(text) || JOB_ID.test(text) || text.split(/[^A-Za-z0-9]/).some(isHash);
}

/** Whether a word such as "src/a.ts" or "(a.ts:3)" names a file. */
const namesFile = (word: string): boolean => word.split(/[^\w.]/).some((part) => {
  const [start, ...rest] = part.toLowerCase().split(".");
  return start !== "" && rest.some((end) => FILE_ENDS.has(end));
});

/** Whether running text holds anything that only a programmer reads. */
export function isTechnical(text: string): boolean {
  const flat = text.split(/\s/).join(" ");
  const withoutOwn = OWN_NAMES.reduce((rest, name) => rest.replaceAll(name, " "), flat);
  return isRaw(flat) || flat.split(" ").some(namesFile) || IDENTIFIER.test(withoutOwn);
}

/** The AI reviewer's sentence for someone who does not program, or undefined if there is none that may be shown. */
export function readSimple(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.split(/\s/).filter((word) => word !== "").join(" ");
  const isFine = text !== "" && text.length <= LONGEST_SIMPLE && !isTechnical(text) && !/[/[\]@#;]|\p{L}\.\p{L}/u.test(text)
    && !text.toLowerCase().split(/[^a-z]/).some((word) => TOOLS.has(word));
  return isFine ? text : undefined;
}

/** The reviewer's own sentence, marked as such and with a space before it, or nothing. */
export function quoteSimple(value: unknown): string {
  const text = readSimple(value);
  return text === undefined ? "" : ` In the words of the AI reviewer: "${text}"`;
}

/** The name of a package, a version or a file, or other words if it holds something that no page may show. */
export function shownName(name: string, otherwise = "one with an unusual name"): string {
  return isRaw(name) || name.trim() === "" ? otherwise : oneLine(name, LONGEST_NAME);
}

const SONAR_WORK = "What SonarQube found in ";

/** What a piece of work is, from its title or its name in an old folder. Undefined if that tells a reader nothing. */
export function nameWork(title: string): string | undefined {
  if (title === "Update vulnerable packages in package-lock.json") {
    return "Update vulnerable packages that other packages bring in";
  }
  const start = title.startsWith("Fix ") ? "Fix ".length : 0;
  const middle = title.indexOf(" in ");
  const rule = middle === -1 ? "" : title.slice(start, middle);
  if (rule.includes(":") && !rule.includes(" ")) {
    const file = shownName(title.slice(middle + " in ".length), "a file");
    return start === 0 ? `${SONAR_WORK}${file}` : `Fix what SonarQube found in ${file}`;
  }
  return isRaw(title) || title.trim() === "" ? undefined : oneLine(title, LONGEST_NAME);
}

/** What a job is about, from its facts as far as it has any, else from its title. */
export function nameJob({ title, file, rule, package: change }: Pick<Job, "title" | "file" | "rule" | "package">): string {
  if (change?.kind === "update") {
    return `Update ${shownName(change.name)} from ${shownName(change.from)} to ${shownName(change.to)}`;
  }
  if (change !== undefined) {
    return change.kind === "group" ? `Update ${change.packages.length} packages together` : "Update vulnerable packages that other packages bring in";
  }
  return file !== undefined && rule !== undefined ? `Fix what SonarQube found in ${shownName(file, "a file")}` : nameWork(title) ?? "Work whose name is not shown here";
}

/** The packages that a job itself updates. */
export const namesIn = (job: Pick<Job, "package"> | undefined): string[] => (job === undefined ? [] : updatesOf(job).map(({ name }) => name));

/* Which cause a reason names. */

/** In small letters. */
const FAR_AWAY = [
  "could not resolve host", "failed to connect", "couldn't connect", "connection was", "connection timed", "connection refused", "connection reset", "connection closed",
  "timed out", "no such host", "dial tcp", "error connecting to", "unexpected eof", "enotfound", "eai_again", "econnre", "etimedout",
];
function isFarAway(text: string): boolean {
  const small = text.toLowerCase();
  return FAR_AWAY.some((part) => small.includes(part));
}
const AI_LIMIT = "The AI's usage limit was reached.";
const NO_CONNECTION = "The internet or an online service could not be reached.";
const OUTPUT = "The end of its output:";

interface Named {
  name: string;
  version: string;
}

/** Reads `typescript@4.9.5` or `typescript@">=5"`. */
function readPackage(word = ""): Named | undefined {
  const at = word.lastIndexOf("@");
  const name = word.slice(0, Math.max(0, at));
  return /^(?:@[\w.~-]{1,60}\/)?[\w.~-]{1,60}$/.test(name) && !isRaw(name) ? { name, version: word.slice(at + 1).replaceAll('"', "") } : undefined;
}

const numbersOf = (version: string): number[] | undefined => (/^\d{1,9}(?:\.\d{1,9}){0,2}$/.test(version) ? version.split(".").map(Number) : undefined);

function isOlder(one: readonly number[], other: readonly number[]): boolean {
  const place = [0, 1, 2].find((index) => (one[index] ?? 0) !== (other[index] ?? 0));
  return place !== undefined && (one[place] ?? 0) < (other[place] ?? 0);
}

/** npm names the version that it tried, which need not be the installed one. Whoever knows the lockfile puts that version in here. */
export const USES_OLDER = "your project uses an older one";

/** Which newer version of which package an update needs, if npm's output says it in the one form that is safe to read. */
function newerNeeded(output: string, changed: readonly string[]): string | undefined {
  const words = output.split(/\s/).filter((word) => !["", "npm", "error", "ERR!"].includes(word));
  const start = words.findIndex((word, index) => word === "dependency:" && words[index - 1] === "resolve");
  const place = words.indexOf("Found:");
  const isPeer = ["peer", "peerOptional"].includes(words[start + 1] ?? "") && words[start + 3] === "from";
  if (start === -1 || place === -1 || !isPeer) {
    return undefined;
  }
  const [found, needed] = [readPackage(words[place + 1]), readPackage(words[start + 2])];
  // The version of a package that the job itself updates is not the one that the project uses.
  if (found === undefined || needed === undefined || found.name !== needed.name || changed.includes(found.name)) {
    return undefined;
  }
  const sign = [">=", "^"].find((one) => needed.version.startsWith(one));
  const least = needed.version.slice(sign?.length ?? 0);
  const [now, wanted] = [numbersOf(found.version), numbersOf(least)];
  if (sign === undefined || now === undefined || wanted === undefined || !isOlder(now, wanted) || (sign === "^" && wanted[0] === 0)) {
    return undefined;
  }
  return `It needs ${needed.name} ${least} or ${sign === "^" ? `a later version ${wanted[0]}` : "newer"}, and ${USES_OLDER}.`;
}

/** Packages that do not fit together, a lost connection or a time limit, else the given words. */
function describeNpm(reason: string, changed: readonly string[], otherwise: string): string {
  const end = reason.indexOf(OUTPUT);
  const [head, output] = end === -1 ? [reason, ""] : [reason.slice(0, end), reason.slice(end + OUTPUT.length)];
  if (/\bERESOLVE\b/.test(output)) {
    const newer = newerNeeded(output, changed);
    return newer === undefined
      ? "This update does not fit together with the versions of other packages that your project uses, so it could not be installed."
      : `This update needs newer versions of other packages than your project uses, so it could not be installed. ${newer}`;
  }
  if (head.includes("did not finish in time")) {
    return "Getting the packages took too long, so it was stopped.";
  }
  return isFarAway(output) ? "The packages could not be fetched, because the internet or the package service could not be reached." : otherwise;
}

/** A run of the AI that failed. Its own words only tell which of the known causes it was. */
function describeAiRun(reason: string): string {
  if (/^\w+(?: \w+)? exited with code \d{1,9} \(permission/i.test(reason)) {
    return "The AI asked for something that it may not do, so it was stopped.";
  }
  if (findUsageLimit(reason, new Date(0)) !== undefined) {
    return AI_LIMIT;
  }
  if (isSetupTrouble(reason)) {
    return "The AI could not be used, because its sign-in or its setup needs you.";
  }
  return isServiceTrouble(reason) ? "The AI's online service was not available." : "The AI stopped without a usable result. The cause is not clear.";
}

type Words = string | ((reason: string, changed: readonly string[]) => string);

const REFUSED_BY_REVIEWER = "The AI reviewer found a problem in the change and refused it.";
const REVIEWER_ASKS = "The AI reviewer is not sure and asks you to look at the change.";
const NOT_REVIEWED = "The AI reviewer gave no usable answer, so nobody has reviewed this change.";
const NOT_SEEN = "The AI reviewer has not looked at the newest version of this change.";
const TESTS_FAILED = "Some of the project's own tests failed with this change, so it was not used.";
const NEVER_RAN = "The project's packages could not be installed, so the tests never ran. That says nothing about the change.";
const CONFLICT = "The project has changed in the same place since, so this cannot be merged as it is.";
const NO_CONFLICT_ANSWER = "GitHub does not say yet whether this can be merged without a conflict.";
const MOVED = "Someone changed the pull request after it was checked, so the checks do not cover its newest version.";
const LEFT_ALONE = "Someone changed this pull request, so NightShift left it alone.";
const CLOSED = "A person closed this pull request, so NightShift left it alone.";
const GATE_FAILED = "SonarQube's quality check did not accept the change.";
const GATE_SILENT = "SonarQube's quality check gave no answer in time, so nobody knows its result.";
const OTHER_FAILED = "Another automatic check on GitHub failed.";
const OTHER_SILENT = "Another automatic check on GitHub gave no result.";
const GITHUB_REFUSED = "GitHub did not accept this step. The cause is not clear from here.";
const NEVER_ALONE = "This kind of change is never merged without you.";
const TEST_PLACE = "The separate place where the tests run was not available.";
const ENDED = "The planned end of the night came before this was finished.";
const SPENT = "The spending limit was reached, so no new work started.";
const DAMAGED = "The saved notes of this work are damaged, so it is held back and not started again.";
const AI_TOO_SLOW = "The AI ran out of time, so there is no finished result.";
const NO_ANSWER = "An AI helper gave no usable answer.";
const STOPPED = "The work stopped because of a problem. NightShift tries it again later.";
const TOO_NEW = "This version is too new, or its age is not known. NightShift waits until a version is 7 days old, unless it fixes a known security hole.";
const HELD = "Another AI helper held this back for now, because other work touches the same file.";
const TOO_RISKY = "An AI helper left this out, because it was not sure that the fix is safe to make without you.";
const LIST_WRONG = "The change touched more package settings than it may, so it was refused.";
const WEAKER_TESTS = "The change would have weakened the project's tests, so it was refused.";
const NO_SAFE_FIX = "It has a known security hole, but there is no update yet that fixes it.";

/** How the crew's own sentences start, in small letters. The first that fits counts, so a longer start comes before a shorter one. */
const STARTS: [start: string, words: Words][] = [
  // Making the change
  ["npm could not make package-lock.json", (reason, changed) =>
    describeNpm(reason, changed, "The new package versions could not be prepared. The exact cause is not clear from here.")],
  ["the package files could not be changed", (reason, changed) =>
    describeNpm(reason, changed, "The new package versions could not be prepared. The exact cause is not clear from here.")],
  ["npm left no readable", "The new package versions could not be prepared. The exact cause is not clear from here."],
  ["npm changed nothing", "The update changed nothing, so there was nothing to use."],
  ["package.json or package-lock.json is missing", "The project's list of packages was not found, so the update could not be made."],
  ["tirion reached its time limit", AI_TOO_SLOW],
  ["tirion ran past its time limit", AI_TOO_SLOW],
  ["tirion exited with code", describeAiRun],
  ["claude code ran past its time limit", AI_TOO_SLOW],
  ["claude code exited with code", describeAiRun],
  ["claude code ended without a result", NO_ANSWER],
  ["omega could not run tirion", "The AI could not be started. The cause is not clear."],
  ["the agent gave an invalid answer", NO_ANSWER],
  ["the scout's agent gave an invalid answer", NO_ANSWER],
  ["invalid answer:", NO_ANSWER],
  ["the plain order is used", "An AI helper gave no usable answer about the order of the work, so the usual order was used."],
  ["a forbidden file was changed", "The AI changed a file that it may not touch, so the change was refused."],
  ["a sonarqube or quality gate setting was changed", "The AI changed a setting of the quality check, which it may not do, so the change was refused."],
  ["it made its own commit or switched branch", "The AI did a step that only NightShift may do, so its change was refused."],
  ["no files were changed", "The AI changed nothing, so there was nothing to use."],
  ["the changed files cannot be added to git", "The change could not be saved, so it was not used."],
  // Tests
  ["the tests failed", TESTS_FAILED],
  ["the packages could not be installed in", NEVER_RAN],
  ["the packages of the base", NEVER_RAN],
  ["the packages could not be installed", (reason, changed) =>
    describeNpm(reason, changed, "The packages that the project needs could not be installed, so the tests never ran.")],
  ["the tests only ran out of time, in run", "The tests took too long and were stopped. That does not say whether the change is right or wrong."],
  ["the tests only ran out of time", "The tests took too long, more than once. That does not say whether the change is right or wrong."],
  ["a .gitattributes file uses", "A special setting of the project keeps the tests from seeing exactly this version, so they did not run."],
  ["the tests: failed", "Some of the project's own tests failed with this change."],
  ["the tests: ran out of time", "The tests took too long, so they gave no result."],
  ["the tests: not run", NEVER_RAN],
  ["the tests: ", "There is no test result for this change."],
  // Checks on GitHub
  ["the sonarqube quality gate failed", GATE_FAILED],
  ["the sonarqube quality gate gave no result", GATE_SILENT],
  ["the quality gate during the job: failed", GATE_FAILED],
  ["the quality gate during the job: ", GATE_SILENT],
  ["the quality gate: failed", GATE_FAILED],
  ["the quality gate: ", GATE_SILENT],
  ["these github checks failed", OTHER_FAILED],
  ["these github checks", OTHER_SILENT],
  ["the other github checks: failed", OTHER_FAILED],
  ["the other github checks: ", OTHER_SILENT],
  // The AI reviewer and what code found
  ["the skeptic, an ai model that reviews every change, rejected it", REFUSED_BY_REVIEWER],
  ["the skeptic, an ai model, rejected", REFUSED_BY_REVIEWER],
  ["the skeptic, an ai model, asks a person to look: nobody has reviewed", NOT_REVIEWED],
  ["the skeptic, an ai model, asks a person to look", REVIEWER_ASKS],
  ["the skeptic, an ai model, has not approved the change: asks a person to look: nobody has reviewed", NOT_REVIEWED],
  ["the skeptic, an ai model, has not approved the change: asks a person to look", REVIEWER_ASKS],
  ["the skeptic, an ai model, has not approved the change: rejected", REFUSED_BY_REVIEWER],
  ["the skeptic has not reviewed", NOT_SEEN],
  ["nobody has reviewed this change", NOT_REVIEWED],
  ["the babysitter, an ai model, says that a person must decide", "An AI helper says that this needs a decision from you, so no second try was made. Its reason is in report.md."],
  ["the test, compiler or lint configuration", "The change also touches the settings with which the code is tested or checked."],
  ["the change is too long to show in full", "The change is so long that the AI reviewer has not seen all of it."],
  // Pull requests
  ["ready, waiting for a person to merge", "It is ready and waits for you to merge it."],
  ["it is a major update", "It is a major update, which may change how the package works."],
  ["the debt scout, an ai model, thought this fix risky", "An AI helper thought this fix risky."],
  ["this kind of change always needs a person", NEVER_ALONE],
  ["a person must merge this kind of change", NEVER_ALONE],
  ["the settings do not say that the tests cover", "NightShift does not know whether your tests check this part of the project, so you merge it. To change that, name the files that your tests cover in the settings file."],
  ["the change is over the size limit", "The change is too large to be merged without you."],
  ["a person undid this change", "You undid this change, so NightShift does not make it again without your clear yes."],
  ["a file that is not text was changed", "A file that is not text was changed, such as a picture. Nobody can see what changed in it, so it is not merged without you."],
  ["a second try was rejected before its push", "A second version of the change was refused, so the pull request still holds the first one."],
  ["not rechecked at the end of the shift", "It was not checked again at the end of the shift, so something may have changed."],
  ["it could not be read again", "It could not be checked again at the end of the shift, so something may have changed."],
  ["it conflicts with the base branch, and the scouts no longer find its work", "NightShift no longer finds the problem that it solves, so nobody needs it any more."],
  ["it has a conflict with the base branch", CONFLICT],
  ["the pull request has a conflict with", CONFLICT],
  ["github does not say yet whether", NO_CONFLICT_ANSWER],
  ["it now holds commit", MOVED],
  ["the pull request now holds commit", MOVED],
  ["a person closed the new pull request", "A person closed the newer pull request, so this one stays open."],
  ["a person closed the pull request", CLOSED],
  ["a person closed its pull request", "A person closed the pull request for this work, so NightShift does not do it again."],
  ["a person made the pull request a draft", "A person marked the pull request as not finished, so NightShift left it alone."],
  ["a person pushed to it", LEFT_ALONE],
  ["github refused", GITHUB_REFUSED],
  ["github does not show the merge yet", "GitHub has not confirmed the merge yet."],
  // Work that is done again
  ["there is no new pull request", "There is no newer pull request that could replace this one."],
  ["its job names no package", "NightShift does not know enough about this work to do it again."],
  // Left out
  ["the agent", TOO_RISKY],
  ["left out by the debt scout", TOO_RISKY],
  ["held back by the foreman", HELD],
  ["its approved solution waits: solved", "The problem is solved already, so the approved solution was not needed."],
  ["its approved solution waits", "You approved a solution for this, but it could not be started yet. NightShift looks at it again later."],
  ["the newest state of the reports", "NightShift could not check everything again that older reports name."],
  ["held back, because the saved state", DAMAGED],
  ["its saved state cannot be read", DAMAGED],
  ["they ask for packages in a form that", "The project asks for these packages in an unusual way, so their updates need a person."],
  ["the package registry gave no usable answer", "The online list of packages gave no usable answer about this package. NightShift asks again later."],
  ["the packages could not be listed", "The project's packages could not be listed, so nothing is known about updates for them. NightShift tries it again later."],
  ["the package file ", LIST_WRONG],
  ["released too recently", TOO_NEW],
  ["its release date is unknown", TOO_NEW],
  ["still in the queue when the shift ended", "There was no time left for this. A later shift may do it."],
  ["stopped with an error", STOPPED],
  ["it stopped with an error", STOPPED],
  ["the issue is about the whole project", "This is about the project as a whole and not about one file, so NightShift cannot fix it."],
  ["the file is not in the base branch", "The file is no longer in the project."],
  ["the fixer may not change this file", "NightShift may not change this file, so this needs a person."],
  ["package-lock.json does not say which version", "It is not known which version of the package the project uses."],
  ["it has a known vulnerability", NO_SAFE_FIX],
  ["npm can fix it only with a major update", "Only a big update of another package would fix this, and that may break things."],
  ["npm can fix it only with", "Only a change to another package's settings would fix this, so it needs a person."],
  ["its name is not a plain package name", "The package has an unusual name, so NightShift left it alone."],
  // Repeated test runs
  ["the log of this shift says nothing about such checks", "NightShift noted no repeated test runs in this shift."],
  ["a check was started, but the shift stopped", "One was started, but the shift stopped before it ended."],
  ["the shift had other work until its end", "NightShift had other work until the end of the shift."],
  ["the shift stopped before it had nothing else to do", "The shift stopped before there was time for them."],
  ["the checks are switched off", "They are switched off."],
  ["when there was nothing else to do, too little time was left", "There was too little time left before the end of the shift."],
  ["after a pause, too little time was left", "There was too little time left before the end of the shift."],
  ["the last check had started less than", "The last one was only a short time before."],
  ["sonarqube had not scanned", "NightShift was waiting for SonarQube's newest results instead."],
  // The night
  ["the models cost", SPENT],
  ["the shift ended", ENDED],
  ["sonarqube last analysed", "SonarQube had not looked at the newest version of the project yet."],
  ["sonarqube refused the sign-in", "SonarQube did not let NightShift in, so its sign-in needs you."],
  ["sonarqube does not allow this", "SonarQube did not let NightShift in, so its sign-in needs you."],
  ["sonarqube cannot find the project", "SonarQube does not know the project, so the settings need you."],
  ["sonarqube did not answer", "SonarQube, the service that checks the code, gave no answer."],
  ["git cannot sign in to github", "NightShift could not sign in to GitHub, so the sign-in needs you."],
  ["the github cli is not signed in", "NightShift could not sign in to GitHub, so the sign-in needs you."],
  ["github did not answer in time", "GitHub gave no answer in time."],
  ["error connecting to", NO_CONNECTION],
  ["the container has no installed packages", "The place where the tests run is not set up, so the settings need you."],
  ["the container cannot run", "The project's tests could not be started, so the settings need you."],
  ["it waits for docker or the container", TEST_PLACE],
  ["docker ", TEST_PLACE],
  ["the container ", TEST_PLACE],
];

/** Our own sentences that start with a name. Each part must be on the first line. */
const PARTS: [part: string, words: string][] = [
  [", which hides a problem instead of solving it", "The change would have hidden a problem instead of solving it, so it was refused."],
  [" disables tests with skip, only, todo or similar", WEAKER_TESTS],
  [" has fewer tests than before: ", WEAKER_TESTS],
  [" has fewer assertions than before: ", "A test now checks less than before."],
  [" was changed, but the job is not about it", "The change also touches a test that it is not about."],
  [" was imported before the change and is not imported anywhere after it", "The project no longer seems to use this package, but it is still updated."],
  [" more facts like these", "There are more points like these."],
  ["package.json was deleted", LIST_WRONG],
  ["package-lock.json was deleted", LIST_WRONG],
  ["package.json changes more than the version of ", LIST_WRONG],
  [", which is not a plain version range", "The project asks for this package in an unusual way, so the update needs a person."],
  [", but the job updates it to ", "The change asked for another version than this update is about, so it was refused."],
  [" was added to or removed from ", LIST_WRONG],
  [" changed or removed more than the package files", "The package tool changed more files than it may, so the update was not used."],
  [" chose another version of ", "The package tool chose another version than this update is about, so it was not used."],
  [" was changed, but only a package job may", LIST_WRONG],
  [" was changed, but this job may only change ", LIST_WRONG],
  ["package.json cannot be read as JSON", "The project's list of packages could not be read after the change, so it was refused."],
  [" is a symbolic link, which is not allowed", "The change added something that is not an ordinary file, so it was refused."],
  [" is another git repo, which is not allowed", "The change added something that is not an ordinary file, so it was refused."],
  [" cannot be read after the change", "A changed file could not be read, so the change was refused."],
  [", and a release must be ", TOO_NEW],
  [" is a prerelease", "The newest version is only a trial version, so NightShift waits."],
  [" on GitHub holds commit ", "Someone else's work is already in the place on GitHub where this change should go, so NightShift left it alone."],
  [" was left alone, because it", "The pull request does not look like the one that NightShift made, so it was left alone."],
  [" already does the same work", "Other work of NightShift already does the same."],
  [" already tried that on the same base commit", "NightShift already tried this again without success, and the project has not changed since."],
  [", which the crew did not check", MOVED],
  [" has a conflict too", "The newer pull request cannot be merged as it is either."],
  [" jobs for this work ended without a pull request", "NightShift tried this several times without success, so it does not try it again."],
];

/** What stands before the real cause. */
const FIXED_WRAPPERS = [
  "error: ", "parked: ", "stopped: ", "rejected: ", "needs a person: ", "no review: ", "the change is not allowed: ", "this change is not allowed: ",
  "a person must look at this: ", "the shift stopped: ", "the shift stopped, because this needs you: ",
  "the debt scout: ", "the dependency scout: ", "fetching the base branch: ", "looking for work: ", "planning the rebuilds, so the queue stays as it is: ",
  "the foreman, so the plain order is used: ", "closing the replaced pull requests: ", "the pull request recheck: ", "a flaky test check: ",
  "a check gave no result: ", "the report: ", "scout: ", "dependency-scout: ", "foreman: ", "rebuild: ", "flaky-tests: ", "approvals: ", "the debt scout skipped it: ",
  "the new job did not pass everything: ",
];
const NAMED_WRAPPERS = [
  /^gave up after \d{1,3} tries: /i,
  /^the container went away \d{1,3} times during the same work: /i,
  /^job [a-z0-9-]{1,100}: /i,
  /^pull request \d{1,9}: /i,
  /^the dependency scout skipped \S{1,214}: /i,
  /^it waits, because the dependency scout skipped \S{1,214}: /i,
  /^\d{1,3} jobs for this group ended without a pull request, the last one with: /i,
];
const MOST_WRAPPERS = 6;

function unwrap(reason: string): string {
  let text = reason.trim();
  for (let round = 0; round < MOST_WRAPPERS; round += 1) {
    const small = text.slice(0, 100).toLowerCase();
    const named = NAMED_WRAPPERS.map((pattern) => pattern.exec(text)?.[0].length ?? 0);
    const length = FIXED_WRAPPERS.find((start) => small.startsWith(start))?.length ?? Math.max(...named);
    if (length === 0) {
      break;
    }
    text = text.slice(length).trimStart();
  }
  return text;
}

const NEWER_PULL = /^pull request (\d{1,9}) (does the same work again|updates to a newer version)( and is ready to merge)?$/;
const NEW_ISSUES = /^the gate passed, but it adds (\d{1,9}) new SonarQube issues/;

/** Our own sentences whose number the reader needs. */
function withNumber(text: string): string | undefined {
  const pull = NEWER_PULL.exec(text);
  if (pull !== null) {
    return `Pull request ${pull[1]} ${pull[2]}${pull[3] ?? ""}.`;
  }
  const issues = NEW_ISSUES.exec(text);
  return issues === null ? undefined : `SonarQube's quality check accepted the change, but found new things to improve in it: ${issues[1]}.`;
}

/** Only a temporary problem leads to a pause, so its text is looked through for which one it was. */
function describePause(text: string): string | undefined {
  if (findUsageLimit(text, new Date(0)) !== undefined) {
    return AI_LIMIT;
  }
  if (/^(?:it waits for )?(?:docker|the container)/i.test(text)) {
    return TEST_PLACE;
  }
  return isFarAway(text) || isServiceTrouble(text) ? NO_CONNECTION : undefined;
}

function recognise(text: string, place: Place, changed: readonly string[]): string | undefined {
  if (place === "pause") {
    return describePause(text);
  }
  const small = text.slice(0, 160).toLowerCase();
  if (small === "merged" || small.startsWith("merged https://")) {
    return "Its pull request was merged.";
  }
  const words = withNumber(text) ?? STARTS.find(([start]) => small.startsWith(start))?.[1];
  if (words !== undefined) {
    return typeof words === "string" ? words : words(text, changed);
  }
  const [line = ""] = text.split("\n");
  if (/^git [a-z-]{1,30} failed: /.test(line) && isFarAway(text)) {
    return NO_CONNECTION;
  }
  if (line.startsWith("the test file ") && line.includes(" was deleted")) {
    return WEAKER_TESTS;
  }
  return PARTS.find(([part]) => line.includes(part))?.[1];
}

/**
 * What happened and what it means, in simple words. `changed` names the packages that the job itself updates. A reason that is
 * not known gives the general sentence of its place, and nothing of its text.
 */
export function simplify(reason: string | null | undefined, place: Place, changed: readonly string[] = []): string {
  const text = unwrap(reason ?? "");
  if (text === "" || text === "no reason was saved" || text === "no reason given") {
    return "The reason was not saved.";
  }
  return recognise(text, place, changed) ?? GENERAL[place];
}

/** The same for several reasons, each sentence only once. */
export const simplifyAll = (reasons: readonly string[], place: Place): string[] => [...new Set(reasons.map((reason) => simplify(reason, place)))];

/** What the AI reviewer said, with its own simple sentence if there is one. Its technical reason is never in it. */
export function describeOpinion(verdict: string, simple: unknown, reason = ""): string {
  const texts: Record<string, string> = { approve: "The AI reviewer approved the change.", person: REVIEWER_ASKS, reject: REFUSED_BY_REVIEWER };
  if (verdict === "person" && reason.startsWith("nobody has reviewed this change")) {
    return NOT_REVIEWED;
  }
  return `${texts[verdict] ?? "What the AI reviewer said is not known."}${quoteSimple(simple)}`;
}
