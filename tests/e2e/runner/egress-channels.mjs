// Run the channels of fixtures/egress.js, each in a page of its own, because some navigate
// it away, and against an endpoint of its own, so that a contact names its channel.
import { setTimeout as sleep } from 'node:timers/promises';

import { listenFor } from './foreign-endpoints.mjs';

// How long a contact may take, and how long the absence of one is watched. The controls
// fail if a channel needs longer, so silence is not mere slowness.
export const WATCH_MS = 3_000;
// All at once they would be more processes than a box with limits allows.
const AT_ONCE = 23;
// Chromium does not prerender for a page with DevTools attached.
const ALONE = new Set(['rulesPrerender']);

/**
 * {channel: result} for each of `channels`. `openPage(fragment)` opens the fixture page and
 * returns {evaluate, close}; with a fragment the page starts the channel itself.
 * `inspect(page, endpoint, channel)` makes the result after the watch.
 */
export async function runChannels(openPage, channels, endpointFor, inspect) {
  const results = {};
  for (let from = 0; from < channels.length; from += AT_ONCE) {
    const batch = await Promise.all(channels.slice(from, from + AT_ONCE).map(async (channel) => ({
      channel,
      endpoint: await endpointFor(channel),
      page: ALONE.has(channel) ? null : await openPage(''),
    })));
    // Only now, so that no channel competes with pages that are still being opened.
    await Promise.all(batch.map(async (entry) => {
      const start = JSON.stringify([entry.channel, entry.endpoint.url]);
      // The page answers first and starts the channel afterwards: where a navigation is
      // refused at once, its frame is replaced, and an answer still under way is lost.
      if (entry.page) await entry.page.evaluate(`setTimeout(egress.start, 0, ...${start})`);
      else entry.page = await openPage(`#${encodeURIComponent(start)}`);
    }));
    await sleep(WATCH_MS);
    await Promise.all(batch.map(async ({ channel, endpoint, page }) => {
      results[channel] = await inspect(page, endpoint, channel);
      await page.close();
    }));
  }
  return Object.fromEntries(channels.map((channel) => [channel, results[channel]]));
}

/** {channel: contacts} for every channel of the fixture. */
export async function countContacts(openPage) {
  const page = await openPage('');
  const channels = await page.evaluate('egress.names');
  await page.close();
  return runChannels(openPage, channels, listenFor, (_, { contacts }) => contacts);
}
