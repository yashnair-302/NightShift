/* Reads what a person types as the name of a GitHub repository. */

const OWNER = /^[a-z\d](?:-?[a-z\d]){0,38}$/i;
const NAME = /^[\w.-]{1,100}$/;

/** "owner/name" from the name itself or from a link to github.com, or undefined for anything else. */
export function readRepoName(given: string): string | undefined {
  const text = given.trim();
  let place = text;
  if (text.includes("://") || /^(?:www\.)?github\.com\//i.test(text)) {
    const address = text.includes("://") ? text : `https://${text}`;
    if (!URL.canParse(address)) {
      return undefined;
    }
    const { protocol, host, username, password, pathname } = new URL(address);
    if (protocol !== "https:" || !["github.com", "www.github.com"].includes(host) || username !== "" || password !== "") {
      return undefined;
    }
    place = pathname.split("/").slice(1, 3).join("/");
  }
  const [owner = "", rawName = "", ...rest] = place.split("/");
  const name = rawName.toLowerCase().endsWith(".git") ? rawName.slice(0, -".git".length) : rawName;
  // A name with a dot at its end or of dots alone would be another folder on Windows.
  const isFine = rest.length === 0 && OWNER.test(owner) && NAME.test(name) && !name.endsWith(".");
  return isFine ? `${owner}/${name}` : undefined;
}

/** The name of the folder for a repository. No two repositories share one, because an owner has no underscore in its name. */
export const folderNameOf = (repo: string): string => repo.toLowerCase().replace("/", "_");

export const suggestedKey = (repo: string): string => repo.replace("/", "_");
