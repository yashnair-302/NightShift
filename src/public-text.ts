import { homedir } from "node:os";

const SECRET_VARIABLES = ["SONAR_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
const SHORTEST_SECRET = 8;

const escaped = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);

/** Matches the folder with either kind of slash, also doubled as in JSON, and as Git Bash writes it. */
function folderPattern(folder: string): RegExp | undefined {
  const [first = "", ...rest] = folder.split(/[\\/]/).filter((part, index) => part !== "" || index === 0);
  if (rest.length === 0) {
    return undefined;
  }
  const slashes = String.raw`[\\/]+`;
  const drive = /^[a-z]:$/i.test(first) ? `(?:${first}|${slashes}${first[0]!})` : escaped(first);
  const parts = [drive, ...rest.map(escaped)].join(slashes);
  return new RegExp(String.raw`${parts}(?![\p{L}\p{N}_-])`, "giu");
}

/** Makes a text fit for the public: the user's home folder becomes `~`, and a token that got in is taken out. */
export function createPublicText(home: string = homedir()): (text: string) => string {
  const pattern = folderPattern(home);
  return (text) => {
    const withoutHome = pattern === undefined ? text : text.replaceAll(pattern, "~");
    return SECRET_VARIABLES.map((name) => process.env[name]?.trim() ?? "")
      .filter((secret) => secret.length >= SHORTEST_SECRET)
      .reduce((clean, secret) => clean.replaceAll(secret, "[removed]"), withoutHome);
  };
}
