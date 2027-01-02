// Guest-facing copy shared by the MCP result and both card templates.
//
// Three states, never two (Vacation Rental Protocol Core v0.1 §9): a stay the
// host says no to (`not_available`), a stay whose availability could not be
// confirmed (`availability_unknown`, and `unknown` for every other failed
// check), and a price that could not be confirmed (`price_not_exact`). A
// missing or unreadable value is never told to the guest as a no.
export const offerStatusMessages = {
  en: {
    not_available: "The home is not available for these dates and this number of guests.",
    availability_unknown: "I could not confirm whether the home is available for those dates.",
    agent_permission_denied: "The host has not allowed this price to be quoted.",
    price_not_exact: "I could not confirm the total price for the stay.",
    direct_booking_url_missing: "The host has not provided a verified booking link.",
    direct_booking_url_not_node_url: "The booking link could not be verified for this host.",
    expired: "The offer has expired, so I cannot confirm whether the home is available for those dates. Ask for a new offer.",
    unknown: "I could not confirm whether the home is available for those dates.",
  },
  sv: {
    not_available: "Boendet är inte tillgängligt för de här datumen och antalet gäster.",
    availability_unknown: "Jag kunde inte bekräfta om boendet är ledigt de datumen.",
    agent_permission_denied: "Värden har inte godkänt att priset visas.",
    price_not_exact: "Jag kunde inte bekräfta totalpriset för vistelsen.",
    direct_booking_url_missing: "Det saknas en verifierad bokningslänk från värden.",
    direct_booking_url_not_node_url: "Bokningslänken kunde inte verifieras för den här värden.",
    expired: "Erbjudandet har gått ut, så jag kan inte bekräfta om boendet är ledigt de datumen. Be om ett nytt erbjudande.",
    unknown: "Jag kunde inte bekräfta om boendet är ledigt de datumen.",
  },
  de: {
    not_available: "Die Unterkunft ist für diese Daten und diese Gästezahl nicht verfügbar.",
    availability_unknown: "Ich konnte nicht bestätigen, ob die Unterkunft an diesen Daten frei ist.",
    agent_permission_denied: "Der Gastgeber hat die Weitergabe dieses Preises nicht freigegeben.",
    price_not_exact: "Ich konnte den Gesamtpreis für den Aufenthalt nicht bestätigen.",
    direct_booking_url_missing: "Es liegt kein verifizierter Buchungslink des Gastgebers vor.",
    direct_booking_url_not_node_url: "Der Buchungslink konnte für diesen Gastgeber nicht verifiziert werden.",
    expired: "Das Angebot ist abgelaufen, daher kann ich nicht bestätigen, ob die Unterkunft an diesen Daten frei ist. Bitte frage ein neues Angebot an.",
    unknown: "Ich konnte nicht bestätigen, ob die Unterkunft an diesen Daten frei ist.",
  },
  fr: {
    not_available: "Le logement n’est pas disponible pour ces dates et ce nombre de voyageurs.",
    availability_unknown: "Je n’ai pas pu confirmer si le logement est disponible à ces dates.",
    agent_permission_denied: "L’hôte n’a pas autorisé la communication de ce prix.",
    price_not_exact: "Je n’ai pas pu confirmer le prix total du séjour.",
    direct_booking_url_missing: "L’hôte n’a pas fourni de lien de réservation vérifié.",
    direct_booking_url_not_node_url: "Le lien de réservation n’a pas pu être vérifié pour cet hôte.",
    expired: "L’offre a expiré, je ne peux donc pas confirmer si le logement est disponible à ces dates. Demandez une nouvelle offre.",
    unknown: "Je n’ai pas pu confirmer si le logement est disponible à ces dates.",
  },
  da: {
    not_available: "Boligen er ikke ledig på disse datoer til dette antal gæster.",
    availability_unknown: "Jeg kunne ikke bekræfte, om boligen er ledig på de datoer.",
    agent_permission_denied: "Værten har ikke godkendt, at prisen vises.",
    price_not_exact: "Jeg kunne ikke bekræfte den samlede pris for opholdet.",
    direct_booking_url_missing: "Der mangler et verificeret bookinglink fra værten.",
    direct_booking_url_not_node_url: "Bookinglinket kunne ikke verificeres for denne vært.",
    expired: "Tilbuddet er udløbet, så jeg kan ikke bekræfte, om boligen er ledig på de datoer. Bed om et nyt tilbud.",
    unknown: "Jeg kunne ikke bekræfte, om boligen er ledig på de datoer.",
  },
  no: {
    not_available: "Boligen er ikke ledig på disse datoene for dette antallet gjester.",
    availability_unknown: "Jeg kunne ikke bekrefte om boligen er ledig på de datoene.",
    agent_permission_denied: "Verten har ikke godkjent at prisen vises.",
    price_not_exact: "Jeg kunne ikke bekrefte totalprisen for oppholdet.",
    direct_booking_url_missing: "Det mangler en verifisert bestillingslenke fra verten.",
    direct_booking_url_not_node_url: "Bestillingslenken kunne ikke verifiseres for denne verten.",
    expired: "Tilbudet har utløpt, så jeg kan ikke bekrefte om boligen er ledig på de datoene. Be om et nytt tilbud.",
    unknown: "Jeg kunne ikke bekrefte om boligen er ledig på de datoene.",
  },
  fi: {
    not_available: "Majoitus ei ole vapaana näinä päivinä tälle vierasmäärälle.",
    availability_unknown: "En voinut vahvistaa, onko majoitus vapaana näinä päivinä.",
    agent_permission_denied: "Majoittaja ei ole antanut lupaa hinnan näyttämiseen.",
    price_not_exact: "En voinut vahvistaa majoituksen kokonaishintaa.",
    direct_booking_url_missing: "Majoittaja ei ole toimittanut vahvistettua varauslinkkiä.",
    direct_booking_url_not_node_url: "Varauslinkkiä ei voitu vahvistaa tämän majoittajan linkiksi.",
    expired: "Tarjous on vanhentunut, joten en voi vahvistaa, onko majoitus vapaana näinä päivinä. Pyydä uusi tarjous.",
    unknown: "En voinut vahvistaa, onko majoitus vapaana näinä päivinä.",
  },
  nl: {
    not_available: "De accommodatie is niet beschikbaar voor deze data en dit aantal gasten.",
    availability_unknown: "Ik kon niet bevestigen of de accommodatie op die data vrij is.",
    agent_permission_denied: "De verhuurder heeft geen toestemming gegeven om deze prijs te tonen.",
    price_not_exact: "Ik kon de totaalprijs van het verblijf niet bevestigen.",
    direct_booking_url_missing: "De verhuurder heeft geen geverifieerde boekingslink verstrekt.",
    direct_booking_url_not_node_url: "De boekingslink kon voor deze verhuurder niet worden geverifieerd.",
    expired: "De aanbieding is verlopen, dus ik kan niet bevestigen of de accommodatie op die data vrij is. Vraag een nieuwe aanbieding aan.",
    unknown: "Ik kon niet bevestigen of de accommodatie op die data vrij is.",
  },
  es: {
    not_available: "El alojamiento no está disponible para estas fechas y este número de huéspedes.",
    availability_unknown: "No he podido confirmar si el alojamiento está libre en esas fechas.",
    agent_permission_denied: "El anfitrión no ha autorizado que se muestre este precio.",
    price_not_exact: "No he podido confirmar el precio total de la estancia.",
    direct_booking_url_missing: "El anfitrión no ha facilitado un enlace de reserva verificado.",
    direct_booking_url_not_node_url: "No se ha podido verificar que el enlace de reserva corresponda a este anfitrión.",
    expired: "La oferta ha caducado, así que no puedo confirmar si el alojamiento está libre en esas fechas. Solicita una oferta nueva.",
    unknown: "No he podido confirmar si el alojamiento está libre en esas fechas.",
  },
  it: {
    not_available: "L’alloggio non è disponibile per queste date e questo numero di ospiti.",
    availability_unknown: "Non è stato possibile confermare se l’alloggio è libero in quelle date.",
    agent_permission_denied: "L’host non ha autorizzato la comunicazione di questo prezzo.",
    price_not_exact: "Non è stato possibile confermare il prezzo totale del soggiorno.",
    direct_booking_url_missing: "L’host non ha fornito un link di prenotazione verificato.",
    direct_booking_url_not_node_url: "Non è stato possibile verificare il link di prenotazione per questo host.",
    expired: "L’offerta è scaduta, quindi non posso confermare se l’alloggio è libero in quelle date. Richiedi una nuova offerta.",
    unknown: "Non è stato possibile confermare se l’alloggio è libero in quelle date.",
  },
  pl: {
    not_available: "Obiekt nie jest dostępny w tych terminach dla tej liczby gości.",
    availability_unknown: "Nie udało mi się potwierdzić, czy obiekt jest wolny w tych terminach.",
    agent_permission_denied: "Gospodarz nie wyraził zgody na podanie tej ceny.",
    price_not_exact: "Nie udało mi się potwierdzić całkowitej ceny pobytu.",
    direct_booking_url_missing: "Gospodarz nie udostępnił zweryfikowanego linku do rezerwacji.",
    direct_booking_url_not_node_url: "Nie udało się potwierdzić, że link do rezerwacji należy do tego gospodarza.",
    expired: "Oferta wygasła, więc nie mogę potwierdzić, czy obiekt jest wolny w tych terminach. Poproś o nową ofertę.",
    unknown: "Nie udało mi się potwierdzić, czy obiekt jest wolny w tych terminach.",
  },
  ar: {
    not_available: "مكان الإقامة غير متاح لهذه التواريخ وهذا العدد من الضيوف.",
    availability_unknown: "تعذّر عليّ تأكيد ما إذا كان مكان الإقامة متاحًا في تلك التواريخ.",
    agent_permission_denied: "لم يسمح المضيف بعرض هذا السعر.",
    price_not_exact: "تعذّر عليّ تأكيد السعر الإجمالي للإقامة.",
    direct_booking_url_missing: "لم يقدّم المضيف رابط حجز تم التحقق منه.",
    direct_booking_url_not_node_url: "تعذّر التحقق من أن رابط الحجز يخص هذا المضيف.",
    expired: "انتهت صلاحية العرض، لذلك لا يمكنني تأكيد ما إذا كان مكان الإقامة متاحًا في تلك التواريخ. اطلب عرضًا جديدًا.",
    unknown: "تعذّر عليّ تأكيد ما إذا كان مكان الإقامة متاحًا في تلك التواريخ.",
  },
} as const;

/** What a search tells the guest when it has no home to show. */
export const searchStatusMessages = {
  en: {
    no_match: "I found no published home that matches the place and the number of guests.",
    search_failed: "The search is not working right now. Try again in a moment.",
  },
  sv: {
    no_match: "Jag hittade inget publicerat boende som passar platsen och antalet gäster.",
    search_failed: "Sökningen fungerar inte just nu. Försök igen om en stund.",
  },
  de: {
    no_match: "Ich habe keine veröffentlichte Unterkunft gefunden, die zu Ort und Gästezahl passt.",
    search_failed: "Die Suche funktioniert gerade nicht. Bitte versuche es gleich noch einmal.",
  },
  fr: {
    no_match: "Je n’ai trouvé aucun logement publié correspondant au lieu et au nombre de voyageurs.",
    search_failed: "La recherche ne fonctionne pas pour le moment. Réessayez dans un instant.",
  },
  da: {
    no_match: "Jeg fandt ingen offentliggjort bolig, der passer til stedet og antallet af gæster.",
    search_failed: "Søgningen virker ikke lige nu. Prøv igen om lidt.",
  },
  no: {
    no_match: "Jeg fant ingen publisert bolig som passer til stedet og antallet gjester.",
    search_failed: "Søket fungerer ikke akkurat nå. Prøv igjen om litt.",
  },
  fi: {
    no_match: "En löytänyt julkaistua majoitusta, joka sopii paikkaan ja vierasmäärään.",
    search_failed: "Haku ei toimi juuri nyt. Yritä hetken kuluttua uudelleen.",
  },
  nl: {
    no_match: "Ik heb geen gepubliceerde accommodatie gevonden die past bij de plaats en het aantal gasten.",
    search_failed: "Het zoeken werkt nu niet. Probeer het zo meteen opnieuw.",
  },
  es: {
    no_match: "No he encontrado ningún alojamiento publicado que encaje con el lugar y el número de huéspedes.",
    search_failed: "La búsqueda no funciona en este momento. Inténtalo de nuevo en un momento.",
  },
  it: {
    no_match: "Non ho trovato nessun alloggio pubblicato adatto al luogo e al numero di ospiti.",
    search_failed: "La ricerca non funziona in questo momento. Riprova tra poco.",
  },
  pl: {
    no_match: "Nie udało mi się znaleźć opublikowanego obiektu pasującego do miejsca i liczby gości.",
    search_failed: "Wyszukiwanie teraz nie działa. Spróbuj ponownie za chwilę.",
  },
  ar: {
    no_match: "لم أجد أي مكان إقامة منشور يناسب الموقع وعدد الضيوف.",
    search_failed: "البحث لا يعمل حاليًا. حاول مرة أخرى بعد قليل.",
  },
} as const;

export type GuestStatusCode =
  | keyof (typeof offerStatusMessages)["en"]
  | keyof (typeof searchStatusMessages)["en"];
export type GuestStatusLanguage = keyof typeof offerStatusMessages;

const LANGUAGES = Object.keys(offerStatusMessages) as GuestStatusLanguage[];

/** «sv-SE» is sv, «nb» and «nn» are no; anything else is English. */
export function guestStatusLanguage(language: unknown): GuestStatusLanguage {
  const code = String(language ?? "").toLowerCase().split("-")[0];
  if (code === "nb" || code === "nn") return "no";
  return (LANGUAGES as string[]).includes(code) ? (code as GuestStatusLanguage) : "en";
}

/** The sentence for `code` in the guest's language. A code without its own sentence is unknown, never a no. */
export function guestStatusMessage(code: unknown, language: unknown): string {
  const lang = guestStatusLanguage(language);
  const messages: Record<string, string> = { ...offerStatusMessages[lang], ...searchStatusMessages[lang] };
  return typeof code === "string" && Object.hasOwn(messages, code) ? messages[code] : messages.unknown;
}

/** The same sentence in every language, for a tool that is not told the guest's language. */
export function guestStatusByLocale(code: GuestStatusCode): Record<GuestStatusLanguage, string> {
  return Object.fromEntries(LANGUAGES.map((lang) => [lang, guestStatusMessage(code, lang)])) as Record<GuestStatusLanguage, string>;
}
