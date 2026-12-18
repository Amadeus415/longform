const longformStorageKey = "longformSettings";

const defaultBlockedPhrases = [
  "#shorts",
  "asmr eating",
  "cringe compilation",
  "fails compilation",
  "prank gone wrong",
  "tiktok compilation",
  "try not to laugh",
  "unboxing haul",
];

function readLongformSettings(stored) {
  return {
    enabled: stored?.enabled !== false,
    hideShorts: stored?.hideShorts !== false,
    blockedPhrases: Array.isArray(stored?.blockedPhrases)
      ? stored.blockedPhrases.filter(phrase => typeof phrase === "string")
      : defaultBlockedPhrases,
    allowedPhrases: Array.isArray(stored?.allowedPhrases)
      ? stored.allowedPhrases.filter(phrase => typeof phrase === "string")
      : [],
  };
}

function normalizeTitle(text) {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function compilePhrases(phrases) {
  return [...new Set(phrases.map(normalizeTitle).filter(Boolean))].map(phrase => {
    const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${literal}(?=$|[^\\p{L}\\p{N}])`, "u");
  });
}
