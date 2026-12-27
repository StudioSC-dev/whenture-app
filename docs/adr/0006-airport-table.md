# 0006: An airport table shipped with the web app

Date: 2026-12-20. Status: accepted.

## Problem

The flight form asked for each airport's time zone by hand, and its name behind a button (STU-949). An airport's code tells both, so the form can fill them in. That needs a list of airports with their codes, names, cities, countries and IANA time zones, with no outside service and no cost, small enough to send to a phone.

## Decision

The web app carries a table of airports, built once from a free source and committed.

- **Source.** `airports.json` from [mwgg/Airports](https://github.com/mwgg/Airports), at commit `a89e4e0dda9d9878337e2da190ebe1ef1d6af705` (1 October 2026, the latest on the day this was decided, 20 December 2026). Its README: "A JSON collection of ~29k entries with basic information about nearly every airport and landing strip in the world. ICAO codes used as keys. Each entry contains IATA code, airport name, city, two-letter ISO country code, elevation above sea level in feet, coordinates in decimal degrees and time zone." The time zones come with the source; nothing works them out.
- **Licence.** The repository is under the MIT licence, read on 20 December 2026: "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software." So the table may ship, with the notice. The notice is the `NOTICE` export of the generated file, which the app keeps with the table, so it is in the file every browser fetches (`cloud-e2e.test.ts` checks it is there).
- **Rows kept.** Entries with an IATA code, 7,918 in the source. A row is kept when its code is three capital letters (the contract's `OriginCode`), its name passes the contract's check for a booking end's name (trimmed, 1 to 200 characters, no NUL), its zone passes the contract's `IanaZone` check, its country is two capital letters, and its city is not blank. An empty city takes the entry's state or region instead. No field may hold `|` or a line break. Of 7,918, 7,913 are kept: one code that is not three capital letters, and four with neither city nor state, are dropped.
- **One row per code.** The source has no two entries with one IATA code today. If it ever has, the first in the source's order (by ICAO key) wins and the others are dropped and counted.
- **Shape.** `apps/web/src/routes/trips/airport-table.ts`: the notice and one string, one airport a line, `code|name|city|country|zone`, sorted by code. About 443 KB, 134 KB gzipped.
- **Loading.** The app imports the file only when a flight form opens, so the build makes it a file of its own. It is not in the entry file, not preloaded, and not in the service worker's precache list (`vite.config.ts` leaves it out), so nobody downloads it before opening a flight form. The home build has no trip screens, so it has no table.
- **Building it again.** Download `airports.json` and `LICENSE` from one commit into a new folder of their own, then run `node apps/web/scripts/airport-table.ts <airports.json> <LICENSE> <commit sha> <commit date as YYYY-MM-DD>`. The script only reads the two files as data, adds no dependency, and prints what it dropped and why. Commit the regenerated file, update the commit, date and counts here, and run `airports.test.ts`.

## Rejected

- **OurAirports (`airports.csv`).** Public domain and well kept, but it has no time zones. Working them out from coordinates needs time zone boundaries (timezone-boundary-builder, under ODbL) and a geometry tool added to the workspace, which this change does not allow.
- **OpenFlights (`airports.dat`).** It has time zones, but it is under ODbL with share-alike and its data has not been updated since 2017.
- **An airport lookup service.** A request per keystroke to a third party, a key, and usually a cost; and the form would stop working offline.
- **The table in the entry file.** Every screen would carry 134 KB that only a flight form uses.

## Accepted gaps

- The table is only as good as the source. A code that moves, closes or is new waits for the next refresh.
- The table can't be used offline before a flight form has fetched it once.
