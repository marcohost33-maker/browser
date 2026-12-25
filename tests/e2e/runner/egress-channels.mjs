// Run every channel of fixtures/egress.js and count what arrives outside.
import { setTimeout as sleep } from 'node:timers/promises';

import { listenFor } from './foreign-endpoints.mjs';

const WATCH_MS = 3_000; // as in browser-egress.e2e.test.js

/**
 * {channel: contacts}. `openPage` opens the fixture page and returns {evaluate}. Every
 * channel gets a page of its own, because some navigate it away.
 */
export async function countContacts(openPage) {
  const names = await (await openPage()).evaluate('egress.names');
  return Object.fromEntries(await Promise.all(names.map(async (channel) => {
    const [endpoint, page] = await Promise.all([listenFor(channel), openPage()]);
    await page.evaluate(`egress.start(${JSON.stringify(channel)}, ${JSON.stringify(endpoint.url)})`);
    await sleep(WATCH_MS);
    return [channel, endpoint.contacts];
  })));
}
