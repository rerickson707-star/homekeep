// What a company calls things, for the emails. The same rules as src/org/words.js in the app.
// say`...` swaps only the fixed wording; everything in ${} (names, notes, titles) is left exactly as typed.
const NOUNS: [string, string, string][] = [["client", "client", "clients"], ["portfolio", "portfolio", "portfolios"],
  ["property", "property", "properties"], ["owner", "owner", "owners"], ["vendor", "vendor", "vendors"], ["inspection", "inspection", "inspections"]];
const PRESETS: Record<string, Record<string, string[]>> = {
  government: { client: ["department", "departments"], portfolio: ["district", "districts"], property: ["facility", "facilities"],
    owner: ["department contact", "department contacts"], vendor: ["contractor", "contractors"] },
  inhouse: { client: ["department", "departments"], portfolio: ["region", "regions"], property: ["site", "sites"],
    owner: ["site contact", "site contacts"], vendor: ["contractor", "contractors"] },
};
const WORD_OK = /^[\p{L}\p{N}][\p{L}\p{N} \-&']*$/u;
const FIND = /\b(?:(an?)(\s+))?(clients?|portfolios?|property|properties|owners?|vendors?|inspections?)\b/gi;
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lowerFirst = (s: string) => (/^\p{Lu}\p{Ll}/u.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const articleFor = (w: string) => (/^(uni|use|usu|uti|eu|one\b)/i.test(w) ? "a" : /^([aeiou]|hour|honou?r)/i.test(w) ? "an" : "a");

export type Say = (input: string | TemplateStringsArray, ...values: unknown[]) => string;

/** organizations.org_profile = { naming, words: { key: [one, many] } } */
export function sayFor(profile: any): Say {
  const p = profile && typeof profile === "object" ? profile : {};
  const src = p.words || PRESETS[p.naming] || {};
  const table = new Map<string, string>();
  for (const [key, one, many] of NOUNS) {
    const pair = Array.isArray(src[key]) ? src[key].slice(0, 2).map((w: unknown) => String(w || "").replace(/\s+/g, " ").trim()) : [];
    if (pair.length === 2 && pair.every((w: string) => w && w.length <= 30 && WORD_OK.test(w))) { table.set(one, pair[0]); table.set(many, pair[1]); }
  }
  const swap = (text: string) => !table.size ? text : text.replace(FIND, (whole, article, gap, word) => {
    const mine = table.get(word.toLowerCase());
    if (!mine) return whole;
    const out = word.charAt(0) !== word.charAt(0).toLowerCase() ? upperFirst(mine) : lowerFirst(mine);
    if (!article) return out;
    const a = articleFor(out);
    return (article.charAt(0) === "A" ? upperFirst(a) : a) + gap + out;
  });
  return (input, ...values) => typeof input === "string" ? swap(input)
    : input.reduce((all, part, i) => all + swap(part) + (i < values.length ? String(values[i]) : ""), "");
}
