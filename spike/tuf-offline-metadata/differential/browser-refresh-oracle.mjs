#!/usr/bin/env node
// Runs the refresh scenarios through the stateful client of this spike.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initClient, refreshClient, TufClientError } from '../client/client-core.mjs';
import { TufSpikeError } from '../tuf-offline.js';

const BASE = 'https://repository.test/metadata/';

const [corpusPath, outputPath] = process.argv.slice(2);
if (!corpusPath || !outputPath) {
  throw new Error('usage: node browser-refresh-oracle.mjs <refresh-corpus.json> <result.json>');
}
const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
const now = new Date(corpus.now);

const mirror = (files) => async (url) => {
  const encoded = files[String(url).slice(BASE.length)];
  if (encoded === undefined) return new Response('', { status: 404 });
  return new Response(Buffer.from(encoded, 'base64'));
};

function storedVersions(directory) {
  return Object.fromEntries(['root', 'timestamp', 'snapshot', 'targets'].map((role) => {
    try {
      return [role, JSON.parse(readFileSync(path.join(directory, `${role}.json`), 'utf8')).signed.version];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [role, null];
    }
  }));
}

/** Why the client refused, or null. */
async function refusal(run) {
  try {
    await run();
    return null;
  } catch (caught) {
    const verdict = caught instanceof TufSpikeError || caught instanceof TufClientError;
    return { name: caught.code ?? caught.name, category: verdict ? 'repository' : 'oracle-fault', message: caught.message };
  }
}

const results = [];
for (const scenario of corpus.scenarios) {
  const parent = mkdtempSync(path.join(tmpdir(), 'browser-tuf-refresh-'));
  try {
    const rootPath = path.join(parent, 'root.json');
    writeFileSync(rootPath, Buffer.from(corpus.trusted_root_b64, 'base64'));
    const directory = path.join(parent, 'metadata');
    // A client that does not even start refuses every refresh.
    const refusedStart = await refusal(() => initClient(directory, rootPath));
    const steps = [];
    for (const step of scenario.steps) {
      const error = refusedStart ?? await refusal(() => refreshClient({
        metadataDir: directory, metadataUrl: BASE, now, fetchImpl: mirror(step.mirror),
      }));
      steps.push({ decision: error === null ? 'accept' : 'reject', error, versions: storedVersions(directory) });
    }
    results.push({ name: scenario.name, steps });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}
writeFileSync(outputPath, `${JSON.stringify({ oracle: 'browser', results }, null, 2)}\n`);
