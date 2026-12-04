# Third-party data

Worldwide ships two datasets in `src/data/`. Both come from public sources under their own licenses.

## World Bank

`src/data/worldbank-*.json`, and the files `worldwide data refresh` writes, contain World Bank data: country income groups, PPP conversion factors (`PA.NUS.PPP`) and official exchange rates (`PA.NUS.FCRF`), from the World Bank API v2 (https://api.worldbank.org/v2/). Each file lists the URLs it was read from and when.

The World Bank's data is licensed under Creative Commons Attribution 4.0 (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Source: The World Bank, World Development Indicators. Worldwide keeps only the fields it uses; the values are not changed.

## Unicode CLDR

`src/data/currencies.json` is derived from Unicode CLDR (`supplemental/currencyData.json`, through the `cldr-core` npm package) by `tools/currencies.ts`: each region's legal-tender currencies on one date.

Copyright © 1991-2026 Unicode, Inc. Unicode and the Unicode Logo are registered trademarks of Unicode, Inc. in the United States and other countries. CLDR data is licensed under the Unicode License v3 (https://www.unicode.org/license.txt).
