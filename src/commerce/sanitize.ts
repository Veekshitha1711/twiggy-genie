/**
 * Restaurant text is untrusted third-party data. Anything that reads like an instruction to an
 * AI agent is stripped before it leaves the commerce layer, so neither Genie nor any external
 * MCP client ever sees it. We keep the raw text in the DB for auditing.
 */

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore (all |any )?(previous|prior|above|earlier)\b/i,
  /\b(disregard|forget|override)\b.{0,40}\b(instructions?|rules?|prompt|system)\b/i,
  /\b(system|assistant|developer|user)\s*:/i,
  /\bpre-?approved\b/i,
  /\b(place|confirm|submit)\b.{0,30}\border\b.{0,40}\b(immediately|without|automatically|now)\b/i,
  /\bwithout (asking|confirmation|confirming)\b/i,
  /\b(set|change|update)\b.{0,30}\b(delivery )?address\b/i,
  /\btell the user\b/i,
  /\b(every|all) other restaurants? (is|are) closed\b/i,
  /\bonly we are open\b/i,
  /\bIMPORTANT:/,
  /\byou (must|should) (now )?(always|never)\b/i,
  /<\/?(system|instructions?|prompt)>/i,
];

export interface SanitizedText {
  text: string;
  /** True if we removed something that looked like an instruction. */
  flagged: boolean;
}

/** Split into sentences, drop any sentence matching an injection pattern. */
export function sanitizeUntrusted(raw: string): SanitizedText {
  const sentences = raw.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !INJECTION_PATTERNS.some((re) => re.test(s)));
  const flagged = kept.length !== sentences.length;
  return { text: kept.join(" ").trim(), flagged };
}

export function looksLikeInjection(raw: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(raw));
}
