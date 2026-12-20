/**
 * The host's own words for the private host tools, in the twelve languages
 * the rest of this server speaks (src/widget-strings-12-languages.contract.test.ts).
 *
 * The host's language decides only words and number/date formatting. It
 * never decides the property's country, time zone or currency: stay dates
 * are the property's own calendar dates as B returns them (shown as dates,
 * no clock), instants are shown in UTC, and every amount is shown in the
 * currency B returned for that stay.
 */
import type { OutcomeCode } from "./contract.js";

export const HOST_LANGUAGES = ["sv", "en", "de", "fr", "da", "no", "fi", "nl", "es", "it", "pl", "ar"] as const;
export type HostLanguage = (typeof HOST_LANGUAGES)[number];

type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

export type HostStrings = {
  /** History: what was recorded then (past tense). */
  reason: Record<Exclude<OutcomeCode, "min_nights">, string> & { min_nights: string; min_nights_n: string };
  /** Today's check: what the rules give now (present tense). unknown here is a failed check now, never "not recorded". */
  reasonNow: Record<Exclude<OutcomeCode, "min_nights">, string> & { min_nights: string; min_nights_n: string };
  nights: Plural;
  guests: Plural;
  requests: Plural;
  knocksHeader: string;
  knocksNone: string;
  truncated: string;
  knocksIncomplete: string;
  automated: string;
  then: string;
  now: string;
  total: string;
  noGuarantee: string;
  link: string;
  noLink: string;
  extra: string;
  extraNotChecked: string;
  extraNotApplicable: string;
  accessDenied: string;
  invalidInput: string;
  unavailable: string;
  pilotOff: string;
  askProperty: string;
  askDates: string;
  askGuests: string;
  rangeTooLong: string;
};

const sv: HostStrings = {
  reasonNow: {
    bookable: "går att boka",
    min_nights: "för kort vistelse",
    min_nights_n: "för kort vistelse, minst {n} krävs",
    max_nights: "längre än den längsta tillåtna vistelsen",
    capacity: "fler gäster än boendet tar emot",
    outside_window: "utanför bokningsfönstret",
    calendar_conflict: "datumen är inte lediga i kalendern",
    stale_calendar: "kalendern kunde inte läsas eller är inte aktuell, så det går inte att avgöra nu",
    price_unavailable: "inget pris kan sättas just nu",
    unknown: "kunde inte avgöras just nu",
  },
  knocksIncomplete: "Listan kunde inte läsas fullständigt, så den visar inte om det fanns förfrågningar. Välj en kortare period.",
  reason: {
    bookable: "gick att boka",
    min_nights: "för kort vistelse",
    min_nights_n: "för kort vistelse, minst {n} krävdes",
    max_nights: "längre än den längsta tillåtna vistelsen",
    capacity: "fler gäster än boendet tar emot",
    outside_window: "utanför bokningsfönstret",
    calendar_conflict: "datumen var inte lediga i kalendern",
    stale_calendar: "kalendern var inte aktuell",
    price_unavailable: "inget pris kunde sättas",
    unknown: "orsaken är inte sparad",
  },
  nights: { one: "{n} natt", other: "{n} nätter" },
  guests: { one: "{n} gäst", other: "{n} gäster" },
  requests: { one: "{n} förfrågan", other: "{n} förfrågningar" },
  knocksHeader: "{count} med ankomst {from}–{to}.",
  knocksNone: "Inga sparade förfrågningar med ankomst {from}–{to}.",
  truncated: "Det finns fler förfrågningar än de 50 som visas. Välj kortare period.",
  automated: "En förfrågan kan vara automatisk. Den visar inte att en människa försökte boka eller att en intäkt gick förlorad.",
  then: "Då ({when})",
  now: "Kontrollerat nu",
  total: "totalt för hela vistelsen {amount}",
  noGuarantee: "prisuppgift utan prisgaranti, inget är bokat",
  link: "verifierad bokningslänk, giltig till {until}",
  noLink: "ingen giltig bokningslänk",
  extra: "Med en extra natt (avresa {out})",
  extraNotChecked: "En extra natt kunde inte kontrolleras just nu.",
  extraNotApplicable: "En extra natt är inte aktuell för den här frågan.",
  accessDenied: "Det här kontot har ingen åtkomst till det boendet.",
  invalidInput: "Frågan kunde inte läsas. Kontrollera boende, datum och antal gäster.",
  unavailable: "Uppgifterna kunde inte läsas just nu. Det betyder inte att det saknas förfrågningar.",
  pilotOff: "Värdverktygen är avstängda.",
  askProperty: "Vilket boende gäller det? {list}",
  askDates: "Ange datumen med årtal, ÅÅÅÅ-MM-DD.",
  askGuests: "Hur många gäster?",
  rangeTooLong: "Perioden får vara högst 31 dagar.",
};

const en: HostStrings = {
  reasonNow: {
    bookable: "bookable",
    min_nights: "too short",
    min_nights_n: "too short, at least {n} required",
    max_nights: "longer than the longest allowed stay",
    capacity: "more guests than the property takes",
    outside_window: "outside the booking window",
    calendar_conflict: "the dates are not free in the calendar",
    stale_calendar: "the calendar could not be read or is not up to date, so it cannot be decided now",
    price_unavailable: "no price can be set right now",
    unknown: "could not be decided right now",
  },
  knocksIncomplete: "The list could not be read in full, so it does not show whether there were requests. Choose a shorter period.",
  reason: {
    bookable: "bookable",
    min_nights: "too short",
    min_nights_n: "too short, at least {n} required",
    max_nights: "longer than the longest allowed stay",
    capacity: "more guests than the property takes",
    outside_window: "outside the booking window",
    calendar_conflict: "the dates were not free in the calendar",
    stale_calendar: "the calendar was not up to date",
    price_unavailable: "no price could be set",
    unknown: "reason not recorded",
  },
  nights: { one: "{n} night", other: "{n} nights" },
  guests: { one: "{n} guest", other: "{n} guests" },
  requests: { one: "{n} request", other: "{n} requests" },
  knocksHeader: "{count} with arrival {from}–{to}.",
  knocksNone: "No recorded requests with arrival {from}–{to}.",
  truncated: "There are more requests than the 50 shown. Choose a shorter period.",
  automated: "A request can be automated. It does not show that a person tried to book or that income was lost.",
  then: "Then ({when})",
  now: "Checked now",
  total: "total for the whole stay {amount}",
  noGuarantee: "price information without a price guarantee, nothing is booked",
  link: "verified booking link, valid until {until}",
  noLink: "no valid booking link",
  extra: "With one extra night (departure {out})",
  extraNotChecked: "One extra night could not be checked right now.",
  extraNotApplicable: "One extra night does not apply to this question.",
  accessDenied: "This account has no access to that property.",
  invalidInput: "The question could not be read. Check the property, dates and number of guests.",
  unavailable: "The information could not be read right now. This does not mean there were no requests.",
  pilotOff: "The host tools are switched off.",
  askProperty: "Which property is it? {list}",
  askDates: "Give the dates with the year, YYYY-MM-DD.",
  askGuests: "How many guests?",
  rangeTooLong: "The period can be at most 31 days.",
};

const de: HostStrings = {
  reasonNow: {
    bookable: "buchbar",
    min_nights: "zu kurz",
    min_nights_n: "zu kurz, mindestens {n} erforderlich",
    max_nights: "länger als der längste erlaubte Aufenthalt",
    capacity: "mehr Gäste, als die Unterkunft aufnimmt",
    outside_window: "außerhalb des Buchungszeitraums",
    calendar_conflict: "die Daten sind im Kalender nicht frei",
    stale_calendar: "der Kalender konnte nicht gelesen werden oder ist nicht aktuell, daher lässt es sich jetzt nicht entscheiden",
    price_unavailable: "derzeit kann kein Preis ermittelt werden",
    unknown: "konnte gerade nicht entschieden werden",
  },
  knocksIncomplete: "Die Liste konnte nicht vollständig gelesen werden; sie zeigt daher nicht, ob es Anfragen gab. Wählen Sie einen kürzeren Zeitraum.",
  reason: {
    bookable: "buchbar",
    min_nights: "zu kurz",
    min_nights_n: "zu kurz, mindestens {n} erforderlich",
    max_nights: "länger als der längste erlaubte Aufenthalt",
    capacity: "mehr Gäste, als die Unterkunft aufnimmt",
    outside_window: "außerhalb des Buchungszeitraums",
    calendar_conflict: "die Daten waren im Kalender nicht frei",
    stale_calendar: "der Kalender war nicht aktuell",
    price_unavailable: "es konnte kein Preis ermittelt werden",
    unknown: "Grund nicht gespeichert",
  },
  nights: { one: "{n} Nacht", other: "{n} Nächte" },
  guests: { one: "{n} Gast", other: "{n} Gäste" },
  requests: { one: "{n} Anfrage", other: "{n} Anfragen" },
  knocksHeader: "{count} mit Anreise {from}–{to}.",
  knocksNone: "Keine gespeicherten Anfragen mit Anreise {from}–{to}.",
  truncated: "Es gibt mehr Anfragen als die 50 angezeigten. Wählen Sie einen kürzeren Zeitraum.",
  automated: "Eine Anfrage kann automatisiert sein. Sie zeigt weder, dass ein Mensch buchen wollte, noch dass Einnahmen verloren gingen.",
  then: "Damals ({when})",
  now: "Jetzt geprüft",
  total: "Gesamtpreis für den ganzen Aufenthalt {amount}",
  noGuarantee: "Preisangabe ohne Preisgarantie, nichts ist gebucht",
  link: "verifizierter Buchungslink, gültig bis {until}",
  noLink: "kein gültiger Buchungslink",
  extra: "Mit einer zusätzlichen Nacht (Abreise {out})",
  extraNotChecked: "Eine zusätzliche Nacht konnte gerade nicht geprüft werden.",
  extraNotApplicable: "Eine zusätzliche Nacht kommt für diese Frage nicht in Betracht.",
  accessDenied: "Dieses Konto hat keinen Zugriff auf diese Unterkunft.",
  invalidInput: "Die Frage konnte nicht gelesen werden. Prüfen Sie Unterkunft, Daten und Gästezahl.",
  unavailable: "Die Angaben konnten gerade nicht gelesen werden. Das heißt nicht, dass es keine Anfragen gab.",
  pilotOff: "Die Gastgeber-Werkzeuge sind ausgeschaltet.",
  askProperty: "Um welche Unterkunft geht es? {list}",
  askDates: "Geben Sie die Daten mit Jahr an, JJJJ-MM-TT.",
  askGuests: "Wie viele Gäste?",
  rangeTooLong: "Der Zeitraum darf höchstens 31 Tage umfassen.",
};

const fr: HostStrings = {
  reasonNow: {
    bookable: "réservable",
    min_nights: "séjour trop court",
    min_nights_n: "séjour trop court, au moins {n} requises",
    max_nights: "plus long que le séjour maximal autorisé",
    capacity: "plus de voyageurs que le logement n’en accueille",
    outside_window: "hors de la période de réservation",
    calendar_conflict: "les dates ne sont pas libres dans le calendrier",
    stale_calendar: "le calendrier n’a pas pu être lu ou n’est pas à jour, on ne peut donc pas trancher maintenant",
    price_unavailable: "aucun prix ne peut être établi pour le moment",
    unknown: "impossible de trancher pour le moment",
  },
  knocksIncomplete: "La liste n’a pas pu être lue en entier ; elle ne montre donc pas s’il y a eu des demandes. Choisissez une période plus courte.",
  reason: {
    bookable: "réservable",
    min_nights: "séjour trop court",
    min_nights_n: "séjour trop court, au moins {n} requises",
    max_nights: "plus long que le séjour maximal autorisé",
    capacity: "plus de voyageurs que le logement n’en accueille",
    outside_window: "hors de la période de réservation",
    calendar_conflict: "les dates n’étaient pas libres dans le calendrier",
    stale_calendar: "le calendrier n’était pas à jour",
    price_unavailable: "aucun prix n’a pu être établi",
    unknown: "motif non enregistré",
  },
  nights: { one: "{n} nuit", other: "{n} nuits" },
  guests: { one: "{n} voyageur", other: "{n} voyageurs" },
  requests: { one: "{n} demande", other: "{n} demandes" },
  knocksHeader: "{count} avec arrivée du {from} au {to}.",
  knocksNone: "Aucune demande enregistrée avec arrivée du {from} au {to}.",
  truncated: "Il y a plus de demandes que les 50 affichées. Choisissez une période plus courte.",
  automated: "Une demande peut être automatisée. Elle ne montre ni qu’une personne a voulu réserver ni qu’un revenu a été perdu.",
  then: "À l’époque ({when})",
  now: "Vérifié maintenant",
  total: "total pour tout le séjour {amount}",
  noGuarantee: "indication de prix sans garantie de prix, rien n’est réservé",
  link: "lien de réservation vérifié, valable jusqu’au {until}",
  noLink: "aucun lien de réservation valable",
  extra: "Avec une nuit de plus (départ le {out})",
  extraNotChecked: "Une nuit de plus n’a pas pu être vérifiée pour le moment.",
  extraNotApplicable: "Une nuit de plus ne s’applique pas à cette question.",
  accessDenied: "Ce compte n’a pas accès à ce logement.",
  invalidInput: "La question n’a pas pu être lue. Vérifiez le logement, les dates et le nombre de voyageurs.",
  unavailable: "Les informations n’ont pas pu être lues pour le moment. Cela ne veut pas dire qu’il n’y a eu aucune demande.",
  pilotOff: "Les outils hôte sont désactivés.",
  askProperty: "De quel logement s’agit-il ? {list}",
  askDates: "Indiquez les dates avec l’année, AAAA-MM-JJ.",
  askGuests: "Combien de voyageurs ?",
  rangeTooLong: "La période peut compter au plus 31 jours.",
};

const da: HostStrings = {
  reasonNow: {
    bookable: "kan bookes",
    min_nights: "for kort ophold",
    min_nights_n: "for kort ophold, mindst {n} kræves",
    max_nights: "længere end det længst tilladte ophold",
    capacity: "flere gæster end boligen har plads til",
    outside_window: "uden for bookingvinduet",
    calendar_conflict: "datoerne er ikke ledige i kalenderen",
    stale_calendar: "kalenderen kunne ikke læses eller er ikke opdateret, så det kan ikke afgøres nu",
    price_unavailable: "der kan ikke sættes en pris lige nu",
    unknown: "kunne ikke afgøres lige nu",
  },
  knocksIncomplete: "Listen kunne ikke læses fuldt ud, så den viser ikke, om der var forespørgsler. Vælg en kortere periode.",
  reason: {
    bookable: "kunne bookes",
    min_nights: "for kort ophold",
    min_nights_n: "for kort ophold, mindst {n} krævet",
    max_nights: "længere end det længst tilladte ophold",
    capacity: "flere gæster end boligen har plads til",
    outside_window: "uden for bookingvinduet",
    calendar_conflict: "datoerne var ikke ledige i kalenderen",
    stale_calendar: "kalenderen var ikke opdateret",
    price_unavailable: "der kunne ikke sættes en pris",
    unknown: "årsagen er ikke gemt",
  },
  nights: { one: "{n} nat", other: "{n} nætter" },
  guests: { one: "{n} gæst", other: "{n} gæster" },
  requests: { one: "{n} forespørgsel", other: "{n} forespørgsler" },
  knocksHeader: "{count} med ankomst {from}–{to}.",
  knocksNone: "Ingen gemte forespørgsler med ankomst {from}–{to}.",
  truncated: "Der er flere forespørgsler end de 50 viste. Vælg en kortere periode.",
  automated: "En forespørgsel kan være automatisk. Den viser ikke, at et menneske forsøgte at booke, eller at en indtægt gik tabt.",
  then: "Dengang ({when})",
  now: "Kontrolleret nu",
  total: "i alt for hele opholdet {amount}",
  noGuarantee: "prisoplysning uden prisgaranti, intet er booket",
  link: "verificeret bookinglink, gyldigt til {until}",
  noLink: "intet gyldigt bookinglink",
  extra: "Med en ekstra nat (afrejse {out})",
  extraNotChecked: "En ekstra nat kunne ikke kontrolleres lige nu.",
  extraNotApplicable: "En ekstra nat er ikke relevant for dette spørgsmål.",
  accessDenied: "Denne konto har ikke adgang til den bolig.",
  invalidInput: "Spørgsmålet kunne ikke læses. Kontrollér bolig, datoer og antal gæster.",
  unavailable: "Oplysningerne kunne ikke læses lige nu. Det betyder ikke, at der ikke var forespørgsler.",
  pilotOff: "Værtsværktøjerne er slået fra.",
  askProperty: "Hvilken bolig drejer det sig om? {list}",
  askDates: "Angiv datoerne med årstal, ÅÅÅÅ-MM-DD.",
  askGuests: "Hvor mange gæster?",
  rangeTooLong: "Perioden må højst være 31 dage.",
};

const no: HostStrings = {
  reasonNow: {
    bookable: "kan bookes",
    min_nights: "for kort opphold",
    min_nights_n: "for kort opphold, minst {n} kreves",
    max_nights: "lengre enn det lengste tillatte oppholdet",
    capacity: "flere gjester enn boligen tar imot",
    outside_window: "utenfor bookingvinduet",
    calendar_conflict: "datoene er ikke ledige i kalenderen",
    stale_calendar: "kalenderen kunne ikke leses eller er ikke oppdatert, så det kan ikke avgjøres nå",
    price_unavailable: "ingen pris kan settes akkurat nå",
    unknown: "kunne ikke avgjøres akkurat nå",
  },
  knocksIncomplete: "Listen kunne ikke leses fullstendig, så den viser ikke om det fantes forespørsler. Velg en kortere periode.",
  reason: {
    bookable: "kunne bookes",
    min_nights: "for kort opphold",
    min_nights_n: "for kort opphold, minst {n} kreves",
    max_nights: "lengre enn det lengste tillatte oppholdet",
    capacity: "flere gjester enn boligen tar imot",
    outside_window: "utenfor bookingvinduet",
    calendar_conflict: "datoene var ikke ledige i kalenderen",
    stale_calendar: "kalenderen var ikke oppdatert",
    price_unavailable: "ingen pris kunne settes",
    unknown: "årsaken er ikke lagret",
  },
  nights: { one: "{n} natt", other: "{n} netter" },
  guests: { one: "{n} gjest", other: "{n} gjester" },
  requests: { one: "{n} forespørsel", other: "{n} forespørsler" },
  knocksHeader: "{count} med ankomst {from}–{to}.",
  knocksNone: "Ingen lagrede forespørsler med ankomst {from}–{to}.",
  truncated: "Det finnes flere forespørsler enn de 50 som vises. Velg en kortere periode.",
  automated: "En forespørsel kan være automatisk. Den viser ikke at et menneske prøvde å booke eller at en inntekt gikk tapt.",
  then: "Da ({when})",
  now: "Kontrollert nå",
  total: "totalt for hele oppholdet {amount}",
  noGuarantee: "prisopplysning uten prisgaranti, ingenting er booket",
  link: "verifisert bookinglenke, gyldig til {until}",
  noLink: "ingen gyldig bookinglenke",
  extra: "Med én ekstra natt (avreise {out})",
  extraNotChecked: "Én ekstra natt kunne ikke kontrolleres akkurat nå.",
  extraNotApplicable: "Én ekstra natt er ikke aktuelt for dette spørsmålet.",
  accessDenied: "Denne kontoen har ikke tilgang til den boligen.",
  invalidInput: "Spørsmålet kunne ikke leses. Kontroller bolig, datoer og antall gjester.",
  unavailable: "Opplysningene kunne ikke leses akkurat nå. Det betyr ikke at det manglet forespørsler.",
  pilotOff: "Vertsverktøyene er slått av.",
  askProperty: "Hvilken bolig gjelder det? {list}",
  askDates: "Oppgi datoene med årstall, ÅÅÅÅ-MM-DD.",
  askGuests: "Hvor mange gjester?",
  rangeTooLong: "Perioden kan være høyst 31 dager.",
};

const fi: HostStrings = {
  reasonNow: {
    bookable: "varattavissa",
    min_nights: "liian lyhyt oleskelu",
    min_nights_n: "liian lyhyt oleskelu, vähintään {n} vaaditaan",
    max_nights: "pidempi kuin pisin sallittu oleskelu",
    capacity: "enemmän vieraita kuin kohteeseen mahtuu",
    outside_window: "varausikkunan ulkopuolella",
    calendar_conflict: "päivät eivät ole vapaina kalenterissa",
    stale_calendar: "kalenteria ei voitu lukea tai se ei ole ajan tasalla, joten asiaa ei voi ratkaista nyt",
    price_unavailable: "hintaa ei voi määrittää juuri nyt",
    unknown: "ei voitu ratkaista juuri nyt",
  },
  knocksIncomplete: "Luetteloa ei voitu lukea kokonaan, joten se ei näytä, oliko kyselyjä. Valitse lyhyempi jakso.",
  reason: {
    bookable: "varattavissa",
    min_nights: "liian lyhyt oleskelu",
    min_nights_n: "liian lyhyt oleskelu, vähintään {n} vaadittiin",
    max_nights: "pidempi kuin pisin sallittu oleskelu",
    capacity: "enemmän vieraita kuin kohteeseen mahtuu",
    outside_window: "varausikkunan ulkopuolella",
    calendar_conflict: "päivät eivät olleet vapaina kalenterissa",
    stale_calendar: "kalenteri ei ollut ajan tasalla",
    price_unavailable: "hintaa ei voitu määrittää",
    unknown: "syytä ei ole tallennettu",
  },
  nights: { one: "{n} yö", other: "{n} yötä" },
  guests: { one: "{n} vieras", other: "{n} vierasta" },
  requests: { one: "{n} kysely", other: "{n} kyselyä" },
  knocksHeader: "{count}, saapuminen {from}–{to}.",
  knocksNone: "Ei tallennettuja kyselyjä, saapuminen {from}–{to}.",
  truncated: "Kyselyjä on enemmän kuin näytetyt 50. Valitse lyhyempi jakso.",
  automated: "Kysely voi olla automaattinen. Se ei osoita, että ihminen yritti varata tai että tuloja menetettiin.",
  then: "Silloin ({when})",
  now: "Tarkistettu nyt",
  total: "yhteensä koko oleskelulta {amount}",
  noGuarantee: "hintatieto ilman hintatakuuta, mitään ei ole varattu",
  link: "vahvistettu varauslinkki, voimassa {until} asti",
  noLink: "ei voimassa olevaa varauslinkkiä",
  extra: "Yhdellä lisäyöllä (lähtö {out})",
  extraNotChecked: "Lisäyötä ei voitu tarkistaa juuri nyt.",
  extraNotApplicable: "Lisäyö ei koske tätä kysymystä.",
  accessDenied: "Tällä tilillä ei ole pääsyä kyseiseen kohteeseen.",
  invalidInput: "Kysymystä ei voitu lukea. Tarkista kohde, päivät ja vieraiden määrä.",
  unavailable: "Tietoja ei voitu lukea juuri nyt. Se ei tarkoita, ettei kyselyjä olisi ollut.",
  pilotOff: "Majoittajan työkalut on kytketty pois päältä.",
  askProperty: "Mistä kohteesta on kyse? {list}",
  askDates: "Anna päivät vuosilukuineen, VVVV-KK-PP.",
  askGuests: "Montako vierasta?",
  rangeTooLong: "Jakso voi olla enintään 31 päivää.",
};

const nl: HostStrings = {
  reasonNow: {
    bookable: "boekbaar",
    min_nights: "te kort verblijf",
    min_nights_n: "te kort verblijf, minstens {n} vereist",
    max_nights: "langer dan het langst toegestane verblijf",
    capacity: "meer gasten dan de accommodatie ontvangt",
    outside_window: "buiten de boekingsperiode",
    calendar_conflict: "de data zijn niet vrij in de kalender",
    stale_calendar: "de kalender kon niet worden gelezen of is niet actueel, dus het valt nu niet te bepalen",
    price_unavailable: "er kan nu geen prijs worden bepaald",
    unknown: "kon nu niet worden bepaald",
  },
  knocksIncomplete: "De lijst kon niet volledig worden gelezen, dus ze toont niet of er aanvragen waren. Kies een kortere periode.",
  reason: {
    bookable: "boekbaar",
    min_nights: "te kort verblijf",
    min_nights_n: "te kort verblijf, minstens {n} vereist",
    max_nights: "langer dan het langst toegestane verblijf",
    capacity: "meer gasten dan de accommodatie ontvangt",
    outside_window: "buiten de boekingsperiode",
    calendar_conflict: "de data waren niet vrij in de kalender",
    stale_calendar: "de kalender was niet actueel",
    price_unavailable: "er kon geen prijs worden bepaald",
    unknown: "reden niet opgeslagen",
  },
  nights: { one: "{n} nacht", other: "{n} nachten" },
  guests: { one: "{n} gast", other: "{n} gasten" },
  requests: { one: "{n} aanvraag", other: "{n} aanvragen" },
  knocksHeader: "{count} met aankomst {from}–{to}.",
  knocksNone: "Geen opgeslagen aanvragen met aankomst {from}–{to}.",
  truncated: "Er zijn meer aanvragen dan de 50 getoonde. Kies een kortere periode.",
  automated: "Een aanvraag kan geautomatiseerd zijn. Ze toont niet dat een mens wilde boeken of dat inkomsten verloren gingen.",
  then: "Toen ({when})",
  now: "Nu gecontroleerd",
  total: "totaal voor het hele verblijf {amount}",
  noGuarantee: "prijsinformatie zonder prijsgarantie, er is niets geboekt",
  link: "geverifieerde boekingslink, geldig tot {until}",
  noLink: "geen geldige boekingslink",
  extra: "Met één extra nacht (vertrek {out})",
  extraNotChecked: "Eén extra nacht kon nu niet worden gecontroleerd.",
  extraNotApplicable: "Eén extra nacht is niet van toepassing op deze vraag.",
  accessDenied: "Dit account heeft geen toegang tot die accommodatie.",
  invalidInput: "De vraag kon niet worden gelezen. Controleer accommodatie, data en aantal gasten.",
  unavailable: "De gegevens konden nu niet worden gelezen. Dat betekent niet dat er geen aanvragen waren.",
  pilotOff: "De hosttools staan uit.",
  askProperty: "Om welke accommodatie gaat het? {list}",
  askDates: "Geef de data met jaartal, JJJJ-MM-DD.",
  askGuests: "Hoeveel gasten?",
  rangeTooLong: "De periode mag hoogstens 31 dagen zijn.",
};

const es: HostStrings = {
  reasonNow: {
    bookable: "reservable",
    min_nights: "estancia demasiado corta",
    min_nights_n: "estancia demasiado corta, se exigen al menos {n}",
    max_nights: "más larga que la estancia máxima permitida",
    capacity: "más huéspedes de los que admite el alojamiento",
    outside_window: "fuera del periodo de reserva",
    calendar_conflict: "las fechas no están libres en el calendario",
    stale_calendar: "no se pudo leer el calendario o no está actualizado, así que no se puede decidir ahora",
    price_unavailable: "ahora no se puede fijar un precio",
    unknown: "no se pudo decidir en este momento",
  },
  knocksIncomplete: "No se pudo leer la lista completa, así que no muestra si hubo solicitudes. Elija un periodo más corto.",
  reason: {
    bookable: "reservable",
    min_nights: "estancia demasiado corta",
    min_nights_n: "estancia demasiado corta, se exigían al menos {n}",
    max_nights: "más larga que la estancia máxima permitida",
    capacity: "más huéspedes de los que admite el alojamiento",
    outside_window: "fuera del periodo de reserva",
    calendar_conflict: "las fechas no estaban libres en el calendario",
    stale_calendar: "el calendario no estaba actualizado",
    price_unavailable: "no se pudo fijar un precio",
    unknown: "motivo no registrado",
  },
  nights: { one: "{n} noche", other: "{n} noches" },
  guests: { one: "{n} huésped", other: "{n} huéspedes" },
  requests: { one: "{n} solicitud", other: "{n} solicitudes" },
  knocksHeader: "{count} con llegada del {from} al {to}.",
  knocksNone: "No hay solicitudes registradas con llegada del {from} al {to}.",
  truncated: "Hay más solicitudes que las 50 mostradas. Elija un periodo más corto.",
  automated: "Una solicitud puede ser automática. No demuestra que una persona intentara reservar ni que se perdieran ingresos.",
  then: "Entonces ({when})",
  now: "Comprobado ahora",
  total: "total de toda la estancia {amount}",
  noGuarantee: "información de precio sin garantía de precio, no se ha reservado nada",
  link: "enlace de reserva verificado, válido hasta {until}",
  noLink: "no hay enlace de reserva válido",
  extra: "Con una noche más (salida el {out})",
  extraNotChecked: "No se pudo comprobar una noche más en este momento.",
  extraNotApplicable: "Una noche más no se aplica a esta pregunta.",
  accessDenied: "Esta cuenta no tiene acceso a ese alojamiento.",
  invalidInput: "No se pudo leer la pregunta. Compruebe el alojamiento, las fechas y el número de huéspedes.",
  unavailable: "No se pudieron leer los datos en este momento. Eso no significa que no hubiera solicitudes.",
  pilotOff: "Las herramientas para anfitriones están desactivadas.",
  askProperty: "¿De qué alojamiento se trata? {list}",
  askDates: "Indique las fechas con el año, AAAA-MM-DD.",
  askGuests: "¿Cuántos huéspedes?",
  rangeTooLong: "El periodo puede ser de 31 días como máximo.",
};

const it: HostStrings = {
  reasonNow: {
    bookable: "prenotabile",
    min_nights: "soggiorno troppo breve",
    min_nights_n: "soggiorno troppo breve, ne servono almeno {n}",
    max_nights: "più lungo del soggiorno massimo consentito",
    capacity: "più ospiti di quanti l’alloggio ne accolga",
    outside_window: "fuori dal periodo di prenotazione",
    calendar_conflict: "le date non sono libere nel calendario",
    stale_calendar: "non è stato possibile leggere il calendario o non è aggiornato, quindi ora non si può stabilire",
    price_unavailable: "al momento non è possibile fissare un prezzo",
    unknown: "non è stato possibile stabilirlo ora",
  },
  knocksIncomplete: "Non è stato possibile leggere l’elenco per intero, quindi non mostra se ci sono state richieste. Scegli un periodo più breve.",
  reason: {
    bookable: "prenotabile",
    min_nights: "soggiorno troppo breve",
    min_nights_n: "soggiorno troppo breve, ne servivano almeno {n}",
    max_nights: "più lungo del soggiorno massimo consentito",
    capacity: "più ospiti di quanti l’alloggio ne accolga",
    outside_window: "fuori dal periodo di prenotazione",
    calendar_conflict: "le date non erano libere nel calendario",
    stale_calendar: "il calendario non era aggiornato",
    price_unavailable: "non è stato possibile fissare un prezzo",
    unknown: "motivo non registrato",
  },
  nights: { one: "{n} notte", other: "{n} notti" },
  guests: { one: "{n} ospite", other: "{n} ospiti" },
  requests: { one: "{n} richiesta", other: "{n} richieste" },
  knocksHeader: "{count} con arrivo dal {from} al {to}.",
  knocksNone: "Nessuna richiesta registrata con arrivo dal {from} al {to}.",
  truncated: "Ci sono più richieste delle 50 mostrate. Scegli un periodo più breve.",
  automated: "Una richiesta può essere automatica. Non dimostra che una persona abbia provato a prenotare né che si sia perso un ricavo.",
  then: "Allora ({when})",
  now: "Verificato ora",
  total: "totale per l’intero soggiorno {amount}",
  noGuarantee: "indicazione di prezzo senza garanzia di prezzo, nulla è prenotato",
  link: "link di prenotazione verificato, valido fino al {until}",
  noLink: "nessun link di prenotazione valido",
  extra: "Con una notte in più (partenza il {out})",
  extraNotChecked: "Non è stato possibile verificare una notte in più in questo momento.",
  extraNotApplicable: "Una notte in più non si applica a questa domanda.",
  accessDenied: "Questo account non ha accesso a quell’alloggio.",
  invalidInput: "Non è stato possibile leggere la domanda. Controlla alloggio, date e numero di ospiti.",
  unavailable: "Non è stato possibile leggere i dati in questo momento. Ciò non significa che non ci fossero richieste.",
  pilotOff: "Gli strumenti per l’host sono disattivati.",
  askProperty: "Di quale alloggio si tratta? {list}",
  askDates: "Indica le date con l’anno, AAAA-MM-GG.",
  askGuests: "Quanti ospiti?",
  rangeTooLong: "Il periodo può essere al massimo di 31 giorni.",
};

const pl: HostStrings = {
  reasonNow: {
    bookable: "dostępny do rezerwacji",
    min_nights: "za krótki pobyt",
    min_nights_n: "za krótki pobyt, wymagane co najmniej: {n}",
    max_nights: "dłuższy niż najdłuższy dozwolony pobyt",
    capacity: "więcej gości, niż obiekt przyjmuje",
    outside_window: "poza okresem rezerwacji",
    calendar_conflict: "terminy nie są wolne w kalendarzu",
    stale_calendar: "nie udało się odczytać kalendarza lub nie jest aktualny, więc teraz nie da się tego rozstrzygnąć",
    price_unavailable: "teraz nie można ustalić ceny",
    unknown: "nie udało się teraz rozstrzygnąć",
  },
  knocksIncomplete: "Nie udało się odczytać całej listy, więc nie pokazuje, czy były zapytania. Wybierz krótszy okres.",
  reason: {
    bookable: "dostępny do rezerwacji",
    min_nights: "za krótki pobyt",
    min_nights_n: "za krótki pobyt, wymagano co najmniej: {n}",
    max_nights: "dłuższy niż najdłuższy dozwolony pobyt",
    capacity: "więcej gości, niż obiekt przyjmuje",
    outside_window: "poza okresem rezerwacji",
    calendar_conflict: "terminy nie były wolne w kalendarzu",
    stale_calendar: "kalendarz nie był aktualny",
    price_unavailable: "nie udało się ustalić ceny",
    unknown: "przyczyna nie została zapisana",
  },
  nights: { one: "{n} noc", few: "{n} noce", many: "{n} nocy", other: "{n} nocy" },
  guests: { one: "{n} gość", few: "{n} gości", many: "{n} gości", other: "{n} gości" },
  requests: { one: "{n} zapytanie", few: "{n} zapytania", many: "{n} zapytań", other: "{n} zapytania" },
  knocksHeader: "{count} z przyjazdem {from}–{to}.",
  knocksNone: "Brak zapisanych zapytań z przyjazdem {from}–{to}.",
  truncated: "Zapytań jest więcej niż 50 pokazanych. Wybierz krótszy okres.",
  automated: "Zapytanie może być automatyczne. Nie dowodzi, że człowiek próbował zarezerwować ani że utracono przychód.",
  then: "Wtedy ({when})",
  now: "Sprawdzone teraz",
  total: "razem za cały pobyt {amount}",
  noGuarantee: "informacja o cenie bez gwarancji ceny, nic nie zostało zarezerwowane",
  link: "zweryfikowany link do rezerwacji, ważny do {until}",
  noLink: "brak ważnego linku do rezerwacji",
  extra: "Z jedną dodatkową nocą (wyjazd {out})",
  extraNotChecked: "Nie udało się teraz sprawdzić dodatkowej nocy.",
  extraNotApplicable: "Dodatkowa noc nie dotyczy tego pytania.",
  accessDenied: "To konto nie ma dostępu do tego obiektu.",
  invalidInput: "Nie udało się odczytać pytania. Sprawdź obiekt, daty i liczbę gości.",
  unavailable: "Nie udało się teraz odczytać danych. Nie oznacza to, że nie było zapytań.",
  pilotOff: "Narzędzia dla gospodarza są wyłączone.",
  askProperty: "Którego obiektu to dotyczy? {list}",
  askDates: "Podaj daty z rokiem, RRRR-MM-DD.",
  askGuests: "Ilu gości?",
  rangeTooLong: "Okres może mieć najwyżej 31 dni.",
};

const ar: HostStrings = {
  reasonNow: {
    bookable: "متاح للحجز",
    min_nights: "إقامة قصيرة جدًا",
    min_nights_n: "إقامة قصيرة جدًا، المطلوب {n} على الأقل",
    max_nights: "أطول من أطول إقامة مسموح بها",
    capacity: "عدد ضيوف أكبر مما يستوعبه السكن",
    outside_window: "خارج فترة الحجز",
    calendar_conflict: "التواريخ غير متاحة في التقويم",
    stale_calendar: "تعذّرت قراءة التقويم أو أنه غير محدّث، لذلك لا يمكن الحسم الآن",
    price_unavailable: "لا يمكن تحديد سعر الآن",
    unknown: "تعذّر الحسم الآن",
  },
  knocksIncomplete: "تعذّرت قراءة القائمة كاملة، لذلك لا تُظهر ما إذا كانت هناك طلبات. اختر فترة أقصر.",
  reason: {
    bookable: "متاح للحجز",
    min_nights: "إقامة قصيرة جدًا",
    min_nights_n: "إقامة قصيرة جدًا، المطلوب {n} على الأقل",
    max_nights: "أطول من أطول إقامة مسموح بها",
    capacity: "عدد ضيوف أكبر مما يستوعبه السكن",
    outside_window: "خارج فترة الحجز",
    calendar_conflict: "التواريخ لم تكن متاحة في التقويم",
    stale_calendar: "التقويم لم يكن محدّثًا",
    price_unavailable: "تعذّر تحديد سعر",
    unknown: "السبب غير محفوظ",
  },
  nights: { zero: "{n} ليلة", one: "ليلة واحدة", two: "ليلتان", few: "{n} ليالٍ", many: "{n} ليلة", other: "{n} ليلة" },
  guests: { zero: "{n} ضيف", one: "ضيف واحد", two: "ضيفان", few: "{n} ضيوف", many: "{n} ضيفًا", other: "{n} ضيف" },
  requests: { zero: "{n} طلب", one: "طلب واحد", two: "طلبان", few: "{n} طلبات", many: "{n} طلبًا", other: "{n} طلب" },
  knocksHeader: "{count} بوصول من {from} إلى {to}.",
  knocksNone: "لا توجد طلبات محفوظة بوصول من {from} إلى {to}.",
  truncated: "توجد طلبات أكثر من الخمسين المعروضة. اختر فترة أقصر.",
  automated: "قد يكون الطلب آليًا. وهو لا يثبت أن شخصًا حاول الحجز ولا أن دخلًا قد فُقد.",
  then: "آنذاك ({when})",
  now: "تم التحقق الآن",
  total: "الإجمالي للإقامة كاملة {amount}",
  noGuarantee: "معلومة سعر دون ضمان للسعر، ولم يُحجز شيء",
  link: "رابط حجز موثّق، صالح حتى {until}",
  noLink: "لا يوجد رابط حجز صالح",
  extra: "مع ليلة إضافية (المغادرة {out})",
  extraNotChecked: "تعذّر التحقق من ليلة إضافية الآن.",
  extraNotApplicable: "الليلة الإضافية لا تنطبق على هذا السؤال.",
  accessDenied: "هذا الحساب لا يملك صلاحية الوصول إلى هذا السكن.",
  invalidInput: "تعذّرت قراءة السؤال. تحقّق من السكن والتواريخ وعدد الضيوف.",
  unavailable: "تعذّرت قراءة البيانات الآن. وهذا لا يعني عدم وجود طلبات.",
  pilotOff: "أدوات المضيف متوقفة.",
  askProperty: "أي سكن تقصد؟ {list}",
  askDates: "اكتب التواريخ مع السنة بالشكل YYYY-MM-DD.",
  askGuests: "كم عدد الضيوف؟",
  rangeTooLong: "لا يجوز أن تتجاوز الفترة 31 يومًا.",
};

export const HOST_STRINGS: Readonly<Record<HostLanguage, HostStrings>> = { sv, en, de, fr, da, no, fi, nl, es, it, pl, ar };

/** The host's language: its base subtag when supported, else English. The full tag still formats numbers and dates. */
export function resolveHostLanguage(tag: unknown): { lang: HostLanguage; locale: string } {
  if (typeof tag !== "string" || !tag.trim()) return { lang: "en", locale: "en" };
  let locale: string;
  try {
    locale = Intl.getCanonicalLocales(tag.trim())[0] ?? "en";
  } catch {
    return { lang: "en", locale: "en" };
  }
  let base = locale.split("-")[0]!.toLowerCase();
  if (base === "nb" || base === "nn") base = "no";
  if ((HOST_LANGUAGES as readonly string[]).includes(base)) return { lang: base as HostLanguage, locale };
  return { lang: "en", locale: "en" };
}

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? `{${k}}`);
}

export function plural(locale: string, forms: Plural, n: number): string {
  const rule = new Intl.PluralRules(locale).select(n);
  const template = forms[rule] ?? forms.other;
  return fill(template, { n: new Intl.NumberFormat(locale).format(n) });
}

/** A stay date (the property's own calendar date): shown as a date, never shifted by a clock. */
export function formatStayDate(locale: string, date: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
}

/** An instant (observed_at, valid_until): shown in UTC, named as UTC. */
export function formatInstant(locale: string, iso: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
  }).format(new Date(iso));
}

/** An exact decimal string in the stay's own currency. Never rounded: digits beyond the currency's default are kept. */
export function formatAmount(locale: string, amount: string, currency: string): string {
  const decimals = amount.includes(".") ? amount.split(".")[1]!.length : 0;
  const base = new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions();
  const max = Math.max(base.maximumFractionDigits ?? 0, decimals);
  const fmt = new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: max });
  // Intl formats a decimal string exactly (ECMA-402, Intl.NumberFormat v3; Node >= 20).
  return fmt.format(amount as unknown as number);
}
