/**
 * Guarded outbound access: the only place in LocalHarness that opens a socket
 * to an address the user did not configure.
 *
 * The package knows nothing about tools, transcripts or policy. It answers
 * one question — "may this URL be read, and what did it actually say?" —
 * and leaves admission, consent and verification to the layers that own
 * them. That is why it has no dependency on @localharness/core.
 */

export {
  checkUrlShape,
  isPrivateAddress,
  pinnedLookup,
  UrlBlockedError,
  vetUrl,
  type BlockReason,
  type GuardOptions,
  type VettedTarget,
} from "./guard.js";
export {
  decodeBody,
  fetchDocument,
  isTextualType,
  WebFetchError,
  type FetchedDocument,
  type FetchLimits,
  type FetchOptions,
} from "./http.js";
export {
  documentToText,
  decodeEntities,
  htmlToText,
  type ExtractedDocument,
  type ExtractOptions,
} from "./extract.js";
export {
  boundResult,
  BraveEngine,
  defaultSearchEngines,
  describeAttempts,
  DuckDuckGoEngine,
  parseBraveHtml,
  parseDuckDuckGoHtml,
  SearchRotation,
  type SearchAttempt,
  type SearchEngine,
  type SearchEngineOptions,
  type SearchOutcome,
  type SearchRequest,
  type SearchResult,
} from "./search.js";
