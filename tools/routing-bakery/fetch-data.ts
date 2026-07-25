/**
 * Downloads the bakery's coastline inputs. Run once, or when the coastline
 * vintage changes (rare — spec §7 Ops).
 *
 * Natural Earth is public domain: no attribution obligation, no licensing
 * exposure, which is the point of choosing it over GSHHG (LGPL) or a commercial
 * dataset. The files are gitignored build inputs, not vendored source.
 */

import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEST = resolve(HERE, "data-src");

const BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson";
const FILES = ["ne_10m_land.geojson", "ne_10m_minor_islands.geojson"];

async function main() {
  mkdirSync(DEST, { recursive: true });
  for (const name of FILES) {
    const target = resolve(DEST, name);
    if (existsSync(target) && statSync(target).size > 0) {
      console.log(`have  ${name} (${(statSync(target).size / 1e6).toFixed(1)} MB)`);
      continue;
    }
    const url = `${BASE}/${name}`;
    process.stdout.write(`fetch ${name} … `);
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`${url} → HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(target));
    console.log(`${(statSync(target).size / 1e6).toFixed(1)} MB`);
  }
  console.log(`\ninputs ready in ${DEST}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
