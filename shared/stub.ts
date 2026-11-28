/**
 * Body of every W0 stub. Throwing (rather than returning an empty value) makes
 * an unfinished package fail loudly in its own tests instead of looking like
 * "no data". Packages delete the call when they implement the function.
 */
export function notImplemented(owner: string, what: string): never {
  throw new Error(`not implemented: ${what} (owner ${owner})`);
}
