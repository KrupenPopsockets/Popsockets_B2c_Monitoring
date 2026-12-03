// Storefront journeys (tests/storefront): which shop to open and what to treat as "known good".
// Mounted into the storefront-monitor container, so an edit applies from the next run without a rebuild.

export const STOREFRONT = {
  /** Locale root of the shop. The journeys start at the site root (this path itself answers 404). */
  url: process.env.STOREFRONT_URL ?? 'https://www.popsockets.com/en-us',

  /** Always in stock and always sold: if this journey fails, the shop itself is likely broken. */
  knownProduct: {
    id: '807622',
    path: '/p/grips/black-%E2%80%94-magsafe-kick-out-grip-and-stand/807622.html',
  },

  /** Added to the browser's user agent so the team can find (or allow) the monitor in logs and the WAF. */
  userAgentTag: 'PopSocketsSyntheticMonitor/1.0',

  /** Global-e geo-locates by IP: these cookies keep the US / USD store from any host location. */
  cookies: {
    GlobalE_Data:
      '%7B%22countryISO%22%3A%22US%22%2C%22cultureCode%22%3A%22en-US%22%2C%22currencyCode%22%3A%22USD%22%2C%22apiVersion%22%3A%222.1.4%22%7D',
    GlobalE_Geo_Popup: 'true',
  },
};
