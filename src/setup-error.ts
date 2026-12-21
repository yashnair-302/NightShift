/** Something only a person can put right, such as a missing program. It stops the whole crew, not just one job. */
export class SetupError extends Error {
  override name = "SetupError";
}
