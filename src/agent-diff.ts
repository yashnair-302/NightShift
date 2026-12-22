import { LOCKFILES } from "./change-policy.ts";
import type { ChangeReader } from "./diff.ts";
import { plainLine, shorten } from "./text.ts";

/** Unchanged lines around each change, so that an agent sees where it belongs. */
const LINES_AROUND = 10;

export interface AgentDiff {
  text: string;
  /** True if a part is missing, apart from lockfiles, which are always left out. */
  isCut: boolean;
}

/** Splits the room so that short texts stay whole and the long ones share the rest equally. */
function shareRoom(lengths: readonly number[], room: number): number[] {
  const shares = lengths.map(() => 0);
  const shortestFirst = [...lengths.keys()].sort((one, other) => lengths[one]! - lengths[other]!);
  let left = Math.max(0, room);
  for (const [position, index] of shortestFirst.entries()) {
    const share = Math.min(lengths[index]!, Math.floor(left / (lengths.length - position)));
    shares[index] = share;
    left -= share;
  }
  return shares;
}

/** The diff for an agent, at most about `longest` characters. Every changed file is named, whatever is cut. */
export async function diffForAgent(
  changes: Pick<ChangeReader, "files" | "patch" | "size">, from: string, to: string, longest: number,
): Promise<AgentDiff> {
  const parts: { heading: string; patch: string }[] = [];
  for (const { path } of await changes.files(from, to)) {
    const name = plainLine(path);
    if (LOCKFILES.test(path)) {
      const { added, removed } = await changes.size(from, to, path);
      parts.push({ heading: `File ${name}: a lockfile, left out here (${added} lines added, ${removed} removed)\n`, patch: "" });
    } else {
      parts.push({ heading: `File ${name}:\n`, patch: await changes.patch(from, to, path, LINES_AROUND) });
    }
  }
  const headings = parts.reduce((sum, { heading }) => sum + heading.length, 0);
  const shares = shareRoom(parts.map(({ patch }) => patch.length), longest - headings);
  const pieces = parts.map(({ heading, patch }, index) => {
    const piece = shorten(patch, shares[index]!);
    return `${heading}${piece}${piece === "" || piece.endsWith("\n") ? "" : "\n"}`;
  });
  const isCut = headings > longest || parts.some(({ patch }, index) => patch.length > shares[index]!);
  // Only so many files that their names alone do not fit can still make it too long.
  return { text: headings > longest ? shorten(parts.map(({ heading }) => heading).join(""), longest) : pieces.join(""), isCut };
}
