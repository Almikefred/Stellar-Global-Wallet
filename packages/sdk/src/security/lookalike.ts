// Lookalike / address-poisoning detection.
//
// Two complementary checks:
//  1. Address poisoning: a destination that shares a prefix/suffix with a
//     known address but differs in the middle.
//  2. Unicode confusables: homoglyphs (Cyrillic/Greek/etc.) that visually
//     mimic ASCII characters in asset codes and domains.

export interface LookalikeMatch {
  address: string;
  matchedAgainst: string;
}

// Minimal Unicode confusables table covering the homoglyphs most commonly
// used to spoof asset codes and domains. Maps confusable code points to the
// ASCII character they visually resemble.
const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "\u0410": "A", "\u0430": "a",
  "\u0412": "B", "\u0432": "b",
  "\u0421": "C", "\u0441": "c",
  "\u0415": "E", "\u0435": "e",
  "\u041D": "H", "\u043D": "h",
  "\u0406": "I", "\u0456": "i",
  "\u041A": "K", "\u043A": "k",
  "\u041C": "M", "\u043C": "m",
  "\u041E": "O", "\u043E": "o",
  "\u0420": "P", "\u0440": "p",
  "\u0421": "C", "\u0441": "c",
  "\u0422": "T", "\u0442": "t",
  "\u0425": "X", "\u0445": "x",
  "\u0423": "Y", "\u0443": "y",
  "\u0405": "S", "\u0455": "s",
  "\u0408": "J", "\u0458": "j",
  // Greek
  "\u0391": "A", "\u03B1": "a",
  "\u0392": "B", "\u03B2": "b",
  "\u0395": "E", "\u03B5": "e",
  "\u0397": "H", "\u03B7": "h",
  "\u0399": "I", "\u03B9": "i",
  "\u039A": "K", "\u03BA": "k",
  "\u039C": "M", "\u03BC": "m",
  "\u039D": "N", "\u03BD": "n",
  "\u039F": "O", "\u03BF": "o",
  "\u03A1": "P", "\u03C1": "p",
  "\u03A4": "T", "\u03C4": "t",
  "\u03A7": "X", "\u03C7": "x",
  "\u03A5": "Y", "\u03C5": "y",
  "\u0396": "Z", "\u03B6": "z",
};

/**
 * Normalize a string by replacing Unicode confusable characters with their
 * ASCII lookalikes. Non-confusable characters are left untouched.
 */
export function normalizeConfusables(input: string): string {
  let out = "";
  for (const ch of input) {
    out += CONFUSABLES[ch] ?? ch;
  }
  return out;
}

/**
 * Returns true when the input contains any Unicode confusable character that
 * could be used to spoof an ASCII asset code or domain.
 */
export function hasConfusables(input: string): boolean {
  for (const ch of input) {
    if (CONFUSABLES[ch] !== undefined) return true;
  }
  return false;
}

/**
 * Detect whether `candidate` is a confusable lookalike of `reference` in the
 * context of asset codes or domains. Returns true when the two differ as raw
 * strings but normalize to the same ASCII form.
 */
export function isConfusableLookalike(candidate: string, reference: string): boolean {
  if (candidate === reference) return false;
  return normalizeConfusables(candidate) === normalizeConfusables(reference);
}

function sharesPrefixSuffix(a: string, b: string): boolean {
  if (a.length < 8 || b.length < 8) return false;
  const prefixLen = 4;
  const suffixLen = 4;
  return (
    a.slice(0, prefixLen) === b.slice(0, prefixLen) &&
    a.slice(-suffixLen) === b.slice(-suffixLen)
  );
}

export function detectLookalike(
  address: string,
  knownAddresses: string[],
): LookalikeMatch | null {
  for (const known of knownAddresses) {
    if (address === known) continue;
    if (sharesPrefixSuffix(address, known)) {
      return { address, matchedAgainst: known };
    }
  }
  return null;
}

export function precheckDestination(
  address: string,
  contacts: string[],
  recentCounterparties: string[],
): LookalikeMatch | null {
  return (
    detectLookalike(address, contacts) ??
    detectLookalike(address, recentCounterparties)
  );
}
