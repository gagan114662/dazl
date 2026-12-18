// Business phone numbers in full international form, and the WhatsApp click-to-chat link built from one (contact depth).
// Client-safe and pure: nothing here reads a store, looks a number up, or sends anything.
//
// A number becomes international only from what is known, never by guessing: a number printed with its country code
// (+27 21 555 0100, 0027 21 555 0100) is read as printed; a number printed the national way (021 555 0100) is read only when
// the country is known, from the company's own website address (example.co.za) or the account's own market. Anything else is
// left as printed, with no WhatsApp link.

// Country calling codes (ITU-T E.164 assignments), by ISO 3166-1 alpha-2 code. Reference data, the same for every customer.
const CODES = 'AD376 AE971 AF93 AG1 AI1 AL355 AM374 AO244 AR54 AS1 AT43 AU61 AW297 AX358 AZ994 BA387 BB1 BD880 BE32 BF226 BG359 ' +
  'BH973 BI257 BJ229 BL590 BM1 BN673 BO591 BQ599 BR55 BS1 BT975 BW267 BY375 BZ501 CA1 CD243 CF236 CG242 CH41 CI225 CK682 CL56 ' +
  'CM237 CN86 CO57 CR506 CU53 CV238 CW599 CY357 CZ420 DE49 DJ253 DK45 DM1 DO1 DZ213 EC593 EE372 EG20 ER291 ES34 ET251 FI358 FJ679 ' +
  'FK500 FM691 FO298 FR33 GA241 GB44 GD1 GE995 GF594 GG44 GH233 GI350 GL299 GM220 GN224 GP590 GQ240 GR30 GT502 GU1 GW245 GY592 ' +
  'HK852 HN504 HR385 HT509 HU36 ID62 IE353 IL972 IM44 IN91 IQ964 IR98 IS354 IT39 JE44 JM1 JO962 JP81 KE254 KG996 KH855 KI686 ' +
  'KM269 KN1 KP850 KR82 KW965 KY1 KZ7 LA856 LB961 LC1 LI423 LK94 LR231 LS266 LT370 LU352 LV371 LY218 MA212 MC377 MD373 ME382 ' +
  'MF590 MG261 MH692 MK389 ML223 MM95 MN976 MO853 MP1 MQ596 MR222 MS1 MT356 MU230 MV960 MW265 MX52 MY60 MZ258 NA264 NC687 NE227 ' +
  'NG234 NI505 NL31 NO47 NP977 NR674 NU683 NZ64 OM968 PA507 PE51 PF689 PG675 PH63 PK92 PL48 PM508 PR1 PS970 PT351 PW680 PY595 ' +
  'QA974 RE262 RO40 RS381 RU7 RW250 SA966 SB677 SC248 SD249 SE46 SG65 SH290 SI386 SK421 SL232 SM378 SN221 SO252 SR597 SS211 ' +
  'ST239 SV503 SX1 SY963 SZ268 TC1 TD235 TG228 TH66 TJ992 TL670 TM993 TN216 TO676 TR90 TT1 TV688 TW886 TZ255 UA380 UG256 US1 ' +
  'UY598 UZ998 VA39 VC1 VE58 VG1 VI1 VN84 VU678 WF681 WS685 XK383 YE967 YT262 ZA27 ZM260 ZW263'
const CALLING: Record<string, string> = Object.fromEntries(CODES.split(' ').map(e => [e.slice(0, 2), e.slice(2)]))
// How a number is written at home. Most countries put a trunk prefix (0) before a national number and drop it in the
// international form. Italy and the two states on its numbering keep the 0. A few use another prefix. Some use none, so a
// national number is the international one without its country code.
const KEEPS_ZERO = new Set(['IT', 'SM', 'VA'])
const OTHER_TRUNK: Record<string, string> = { RU: '8', KZ: '8', BY: '8', HU: '06' }
const NO_TRUNK = new Set(['AD', 'BH', 'CY', 'CZ', 'DK', 'EE', 'ES', 'GR', 'GT', 'HK', 'HN', 'IS', 'KW', 'LU', 'LV', 'MC', 'MO', 'MT', 'NI', 'NO', 'OM', 'PA', 'PL', 'PT', 'QA', 'SG', 'SV', 'CR'])

export const callingCode = (country: string | null | undefined): string | null => (country && CALLING[country.toUpperCase()]) || null

// The country a website address belongs to, from its country-code ending (example.co.za -> ZA, example.co.uk -> GB). A generic
// ending (.com, .org, .io and the like) says nothing, so it gives null.
export function countryOfSite(host: string | null | undefined): string | null {
  const h = String(host ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/:?#]/)[0].replace(/\.$/, '')
  const tld = h.split('.').pop() ?? ''
  if (!/^[a-z]{2}$/.test(tld) || h.split('.').length < 2) return null
  const iso = tld === 'uk' ? 'GB' : tld.toUpperCase()
  // .io, .co, .ai, .tv, .me and similar are sold worldwide, so their ending says nothing about where the business is
  if (/^(IO|CO|AI|TV|ME|FM|LY|GG|SH|AC|TO|WS|NU|CC|IM|LA|VC|TK)$/.test(iso) && !/\.(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(h)) return null
  return CALLING[iso] ? iso : null
}

// The number in E.164 form (+ and 8 to 15 digits), or null when it can't be read without guessing.
export function toE164(raw: string | null | undefined, country?: string | null): string | null {
  const s = String(raw ?? '').trim()
  if (!s || /[a-z]/i.test(s.replace(/\b(?:ext|x)\.?\s*\d+$/i, ''))) return null
  const main = s.replace(/\s*(?:ext\.?|x|#)\s*\d{1,6}$/i, '') // an extension can't be dialled from a chat link
  // An optional domestic trunk prefix is printed as (0) after the calling code.
  // Dial links and opt-outs must use the same international number. Preserve
  // the zero when it is part of the international subscriber number.
  const normalized = main.replace(/^(\+|00)(\d{1,3})\s*\(0\)/, (prefix, marker, code) =>
    [...KEEPS_ZERO].some(iso => CALLING[iso] === code) ? prefix : marker + code)
  const digits = normalized.replace(/\D/g, '')
  const ok = (d: string) => /^[1-9]\d{7,14}$/.test(d) ? `+${d}` : null
  if (/^\s*\+/.test(main)) return ok(digits)
  if (digits.startsWith('00')) return ok(digits.slice(2))
  const code = callingCode(country)
  if (!code) return null
  const iso = String(country).toUpperCase()
  if (code === '1') {
    // the North American plan: ten digits, or eleven written with the leading 1
    const d = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
    return d.length === 10 && /^[2-9]/.test(d) ? `+1${d}` : null
  }
  const intl = digits.startsWith(code) && digits.length >= code.length + 7
  if (NO_TRUNK.has(iso)) {
    // no trunk prefix: a number that starts with the country code and is long enough for it was written without its +
    if (intl && digits.length >= code.length + 8) return ok(digits)
    return digits.length >= 6 && digits.length <= 12 && !digits.startsWith('0') ? ok(code + digits) : null
  }
  if (KEEPS_ZERO.has(iso)) {
    if (digits.startsWith('0') || digits.startsWith('3')) return digits.startsWith(code) && intl ? ok(digits) : ok(code + digits)
    return intl ? ok(digits) : null
  }
  const trunk = OTHER_TRUNK[iso] ?? '0'
  if (digits.startsWith(trunk)) {
    const national = digits.slice(trunk.length)
    return national.length >= 6 && national.length <= 12 ? ok(code + national) : null
  }
  // written without the trunk prefix: only a number that starts with the country code can be read (27 21 555 0100)
  return intl ? ok(digits) : null
}

// The same number written two ways compares equal by its digits.
export const phoneKey = (e164: string): string => e164.replace(/\D/g, '')

// WhatsApp click-to-chat (https://wa.me/<number>?text=<words>): it opens WhatsApp on the person's own phone or computer
// with the words filled in, and they press send themselves. dazl sends nothing and never learns whether it was sent.
// Links much past this length are cut by some browsers and phones, so a longer one is not offered.
export const WHATSAPP_MAX = 4000
export function whatsappHref(e164: string, text: string): string | null {
  const d = phoneKey(e164)
  if (!/^[1-9]\d{7,14}$/.test(d)) return null
  const href = `https://wa.me/${d}?text=${encodeURIComponent(text.replace(/\r\n|\r/g, '\n'))}`
  return href.length <= WHATSAPP_MAX ? href : null
}
