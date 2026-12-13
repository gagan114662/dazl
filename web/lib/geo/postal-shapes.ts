// What a postal code looks like, by country (ISO code -> shape). A data table: adding a country is adding a row, and no code branches on
// one. A country with no row is read by the general shape (a run of 4 to 6 digits, as most of the world writes one).
export const POSTAL_SHAPE: Record<string, RegExp> = {
  CA: /\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b/i,
  GB: /\b(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})\b/i,
  US: /\b\d{5}(?:-\d{4})?\b/,
  IE: /\b[A-Z]\d{2}\s?[A-Z\d]{4}\b/i,
  NL: /\b\d{4}\s?[A-Z]{2}\b/,
}
const GENERAL = /\b\d{4,6}\b/
export const postalShape = (country: string): RegExp => POSTAL_SHAPE[country.toUpperCase()] ?? GENERAL
