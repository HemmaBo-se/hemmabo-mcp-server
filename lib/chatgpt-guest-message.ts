/**
 * The guest's short message on /mcp/chatgpt for a verified, current and
 * bookable offer: the stay is available for the dates, and the signed total
 * for the guest count. Twelve languages, the same ones as the card. The total
 * is formatted exactly as the card formats it (lib/apps-widget-html.ts
 * `money`), so the message and the card show the same amount.
 *
 * The message never says a booking was made or that the home is held, and it
 * never names when the offer expires (valid_until stays in the result for the
 * validity check only).
 */
import { currencyMinorDigits } from "./currency-minor-digits.js";

export const GUEST_MESSAGE_LANGUAGES = ["sv", "en", "de", "fr", "da", "no", "fi", "nl", "es", "it", "pl", "ar"] as const;
type Lang = (typeof GUEST_MESSAGE_LANGUAGES)[number];

/** Same table as the card's LOCALE_BY_LANGUAGE. */
const LOCALE_BY_LANGUAGE: Readonly<Record<Lang, string>> = {
  sv: "sv-SE", en: "en-GB", de: "de-DE", fr: "fr-FR", da: "da-DK",
  no: "nb-NO", fi: "fi-FI", nl: "nl-NL", es: "es-ES", it: "it-IT",
  pl: "pl-PL", ar: "ar",
};

type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

/** «{n} guests» after the preposition each sentence uses. */
const GUESTS: Readonly<Record<Lang, Plural>> = {
  sv: { one: "1 gäst", other: "{n} gäster" },
  en: { one: "1 guest", other: "{n} guests" },
  de: { one: "1 Gast", other: "{n} Gäste" },
  fr: { one: "1 voyageur", other: "{n} voyageurs" },
  da: { one: "1 gæst", other: "{n} gæster" },
  no: { one: "1 gjest", other: "{n} gjester" },
  fi: { one: "1 vieraalle", other: "{n} vieraalle" },
  nl: { one: "1 gast", other: "{n} gasten" },
  es: { one: "1 huésped", other: "{n} huéspedes" },
  it: { one: "1 ospite", other: "{n} ospiti" },
  pl: { one: "1 gościa", other: "{n} gości" },
  ar: { one: "ضيف واحد", two: "ضيفين", few: "{n} ضيوف", many: "{n} ضيفًا", other: "{n} ضيف" },
};

const SENTENCES: Readonly<Record<Lang, string>> = {
  sv: "{name} går att boka för de här datumen. Det verifierade totalpriset för {guests} är {total}.",
  en: "{name} is available for these dates. The verified total for {guests} is {total}.",
  de: "{name} ist für diese Daten verfügbar. Der verifizierte Gesamtpreis für {guests} beträgt {total}.",
  fr: "{name} est disponible à ces dates. Le prix total vérifié pour {guests} est de {total}.",
  da: "{name} kan bookes på disse datoer. Den verificerede samlede pris for {guests} er {total}.",
  no: "{name} kan bookes på disse datoene. Den verifiserte totalprisen for {guests} er {total}.",
  fi: "{name} on vapaana näinä päivinä. Varmennettu kokonaishinta {guests} on {total}.",
  nl: "{name} is beschikbaar op deze data. De geverifieerde totaalprijs voor {guests} is {total}.",
  es: "{name} está disponible en estas fechas. El precio total verificado para {guests} es {total}.",
  it: "{name} è disponibile in queste date. Il prezzo totale verificato per {guests} è {total}.",
  pl: "Obiekt {name} jest dostępny w tych terminach. Zweryfikowana cena całkowita dla {guests} wynosi {total}.",
  ar: "{name} متاح في هذه التواريخ. السعر الإجمالي الموثَّق لإقامة {guests} هو {total}.",
};

/** «nb», «nn» and «sv-SE» resolve like the card; anything else is English. */
export function guestMessageLanguage(language: unknown): Lang {
  const code = String(language ?? "").toLowerCase().split("-")[0];
  if (code === "nb" || code === "nn") return "no";
  return (GUEST_MESSAGE_LANGUAGES as readonly string[]).includes(code) ? (code as Lang) : "en";
}

/** The card's money(): currency style, whole units for a whole amount. */
export function formatGuestTotal(amount: number, currency: string, lang: Lang): string {
  const digits = Number.isInteger(amount) ? 0 : (currencyMinorDigits[currency.toUpperCase()] ?? 2);
  const locale = LOCALE_BY_LANGUAGE[lang];
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amount);
  } catch {
    return `${new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount)} ${currency}`;
  }
}

function guestsPhrase(guests: number, lang: Lang): string {
  const forms = GUESTS[lang];
  const rule = new Intl.PluralRules(LOCALE_BY_LANGUAGE[lang]).select(guests);
  const form = guests === 1 && forms.one ? forms.one : (forms[rule] ?? forms.other);
  return form.replace("{n}", new Intl.NumberFormat(LOCALE_BY_LANGUAGE[lang]).format(guests));
}

/**
 * The message, or null when a fact it needs is missing (the caller then sends
 * no message rather than a guessed one).
 */
export function bookableGuestMessage(input: {
  language: unknown;
  name: unknown;
  guests: unknown;
  total: unknown;
  currency: unknown;
}): string | null {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const guests = typeof input.guests === "number" && Number.isInteger(input.guests) && input.guests > 0 ? input.guests : null;
  const total = typeof input.total === "number" && Number.isFinite(input.total) ? input.total : null;
  const currency = typeof input.currency === "string" && /^[A-Za-z]{3}$/.test(input.currency) ? input.currency.toUpperCase() : null;
  if (!name || guests === null || total === null || currency === null) return null;
  const lang = guestMessageLanguage(input.language);
  return SENTENCES[lang]
    .replace("{name}", name)
    .replace("{guests}", guestsPhrase(guests, lang))
    .replace("{total}", formatGuestTotal(total, currency, lang));
}
