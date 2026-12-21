import { onTestFinished, vi } from "vitest";
import type { Clock } from "../src/clock.ts";

export const PROJECT = "owner_target";

export interface SonarRequest {
  path: string;
  query: Record<string, string>;
  method: string;
  authorization: string | null;
  url: string;
}

/** Replaces fetch, so no test reaches SonarQube. The handler returns a JSON value, a Response, or throws. */
export function stubSonar(handler: (request: SonarRequest) => unknown): SonarRequest[] {
  const requests: SonarRequest[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin !== "https://sonarcloud.io") {
      throw new Error(`Unexpected address ${origin}`);
    }
    const request = {
      path: pathname.slice(1),
      query: Object.fromEntries(searchParams),
      method: init.method ?? "GET",
      authorization: new Headers(init.headers).get("authorization"),
      url,
    };
    requests.push(request);
    const answer = await handler(request);
    return answer instanceof Response ? answer : Response.json(answer);
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  return requests;
}

export function issue(key: string, file: string, changes: Record<string, unknown> = {}) {
  return {
    key, rule: "typescript:S7773", type: "CODE_SMELL", component: `${PROJECT}:${file}`, line: 1, message: "Prefer that.", ...changes,
  };
}

export const issuePage = (issues: unknown[], total = issues.length) => ({ paging: { total }, issues });

/** A clock that jumps ahead instead of waiting. */
export function fastClock(start = Date.parse("2026-12-21T18:00:00Z")): Clock & { slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    now: () => new Date(start + slept.reduce((sum, ms) => sum + ms, 0)),
    sleep: async (ms) => void slept.push(ms),
  };
}
