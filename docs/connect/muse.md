# Find a vacation rental with HemmaBo in Muse

HemmaBo is software for hosts. Muse can find published homes, check dates and
show the host's own website. Guests can visit that website to see the host's
current price and terms, book and pay the host directly.

## Connection

- Endpoint `https://www.hemmabo.com/mcp/muse`
- MCP Streamable HTTP over POST, JSON-RPC 2.0, stateless
- Headers `Content-Type: application/json` and `Accept: application/json, text/event-stream`
- Reviewers and guests see the same two public tools. The connector requires no HemmaBo account.

## Age requirements

[Meta limits access to Muse in the EU to people aged 18 or older](https://about.fb.com/news/2026/12/meet-muse-your-personal-ai-agent-now-in-the-eu/).
Meta handles account checks separately. The connector accepts no age, date
of birth, identity document or age confirmation from a guest.

Each home can have its own minimum age for the person booking. Both tools
report it in years as `minimum_guest_age` with
`minimum_guest_age_applies_to` set to `person_booking`. For example, 25
means the person making the booking needs to be at least 25. This gives
no information about accompanying children. A missing or invalid limit
returns `null`, which means the limit is unknown.

An open calendar says nothing about a guest's eligibility. Guests confirm
their age themselves when booking on the host's website. The connector
does not verify age or identity.

## Tools

| Tool | Class | Effect |
|---|---|---|
| `hemmabo_search_properties` | Read | Finds published homes for a stay |
| `hemmabo_check_availability` | Read | Checks one home's calendar |

Neither tool reserves dates, creates a price hold, changes a booking, takes a
payment or sends a message. The connector has no fields for guest contact
details or payment information. The service can limit request rates.

## Inputs and results

An asterisk marks a required field. Dates use YYYY-MM-DD. Arrival is today
(UTC) or later. Departure is later than arrival and its night is excluded.
Guest count is a positive integer.

### `hemmabo_search_properties`

- **Input:** `guests`*, `checkIn`*, `checkOut`*, `region`, `country`, `amenities`, `excludedAmenities`.
- **Output:** `properties` lists matching homes alphabetically. Each includes
  `propertyId`, name, location, capacity and `host_url`, the home page on the
  host's domain. The link carries no dates, guest details or checkout parameters.
  `unavailableMatches` lists calendar and minimum-stay mismatches with reasons.

Location and amenities are optional. Amenities use lists of names such as
`["wifi", "sauna"]`. Included amenities require a host declaration of presence,
excluded amenities a declaration of absence. An unanswered question matches
neither. Search does not calculate a price or request an offer. A home with an unverifiable incoming calendar is omitted
from available results. An empty list does not prove that every home is taken.

### `hemmabo_check_availability`

- **Input:** `propertyId`*, `checkIn`*, `checkOut`*, `guests`.
- **Output:** `available` for the requested dates and a reason if unavailable.
  The calendar check uses the home's identifier from search. It checks capacity
  when a guest count is supplied. A successful check includes the same
  `host_url` as search. It does not check the price.

Both tools check the local arrival day, booking window, minimum and maximum
stay, manual blocks, imported reservations, existing bookings and active
temporary locks. Turnaround buffers apply to bookings and channel reservations.
Manual blocks and locks cover only their own dates. An incomplete rule or
calendar read returns `availability_unverifiable`.
Availability can change after the check. A stale incoming calendar returns
`calendar_sync_stale`. A failed sync check returns `calendar_sync_unverified`.
Neither error confirms availability. Unpublished or unknown homes return a
property error. Invalid inputs return an error. HTTP 429 indicates a rate limit.

## Review without a transaction

1. Initialize the connection and request `tools/list`. Compare the two names
   and their read-only annotations with the table above.
2. Run search for two guests and a future week, with no location filter.
   Inventory varies. If no home matches, try different future dates.
3. For an available match, repeat the dates and guest count with its
   `propertyId` in the calendar check. Compare the host website and minimum
   age in both results. No purchase or private guest information is needed.
4. Repeat with departure equal to arrival. Both tools reject the date range.
