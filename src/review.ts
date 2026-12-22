import type { Review } from "./job.ts";
import type { Change } from "./ports.ts";

/** The latest review of exactly the change's commit. */
export function reviewOf({ commit, reviews }: Pick<Change, "commit" | "reviews">): Review | undefined {
  return reviews?.findLast((review) => review.commit === commit);
}

export function describeReview({ verdict, reason }: Review): string {
  if (verdict === "approve") {
    return "approved";
  }
  return `${verdict === "reject" ? "rejected" : "asks a person to look"}: ${reason}`;
}

/** Why the saved review does not let the crew merge this commit, or undefined if it does. */
export function whyReviewStops(change: Pick<Change, "commit" | "reviews">): string | undefined {
  const review = reviewOf(change);
  if (review === undefined) {
    return `the Skeptic has not reviewed commit ${change.commit}`;
  }
  if (review.verdict !== "approve") {
    return `the Skeptic, an AI model, has not approved the change: ${describeReview(review)}`;
  }
  return review.facts.length === 0 ? undefined : `a person must look at this: ${review.facts.join("; ")}`;
}
