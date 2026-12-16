// The shape of a public LinkedIn profile search result, shared by the people pass (people-search.ts) and the people-first
// search (lib/search/people-first.ts). Only the result line is read; dazl never opens, logs into or scrapes LinkedIn.
export const PROFILE = /^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[A-Za-z0-9\-_%]{3,100}\/?$/
// A role the result itself marks as past, in any of the title line's languages we search. Such a person is not a buyer now.
export const PAST = /\b(?:former|formerly|previous|previously|past|ex|retired|emeritus|ehemalig\w*|ancien\w*|antigu\w*|exdirector\w*)\b|\bex-/i
export const NAME = /^(?:(?:Dr|Mr|Ms|Mrs)\.?\s+)?[\p{Lu}][\p{L}'’-]{1,24}(?:\s+[\p{Lu}]\.?)?(?:\s+[\p{Lu}][\p{L}'’-]{1,24}){1,2}$/u
