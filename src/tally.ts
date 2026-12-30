import { XMLParser } from "fast-xml-parser";
import { addContext, addNote, answersSoFar, pinnedAddress, rememberSent, requestCompany } from "./context.js";
import { companiesIn, findTally, Found, LIST } from "./finder.js";
import { keepBefore, keepAfter } from "./changes.js";
import { assertAcceptable } from "./guard.js";
import { unescapeXml } from "./preserve.js";
import { masterList, CollectionField, CollectionFilter, ReadRequest } from "./reads.js";

export type { CollectionField, CollectionFilter } from "./reads.js";

export const TALLY_URL = process.env.TALLY_URL ?? "http://localhost:9000";

const TIMEOUT_MS = 30_000;
// Giving up on a save leaves it unknown whether it was made, so it gets longer.
const WRITE_TIMEOUT_MS = 90_000;

// Where Tally really is: the address in the settings, unless it has moved to
// another port or a company is open in another Tally window.
let address = TALLY_URL;
const homes = new Map<string, string>();
export const tallyAddress = (company = requestCompany()): string => pinnedAddress() ?? addressOf(company);
export const addressOf = (company?: string): string => homes.get(company?.trim().toLowerCase() ?? "") ?? address;

// The company was just seen open at this address, whatever was known of it before.
export const seenAt = (company: string, url: string): void => void homes.set(company.trim().toLowerCase(), url);

// Tally isn't where the settings say, so what is on its screen may not be the
// company the user has in mind.
export const hasMoved = (): boolean => !sameAddress(address, TALLY_URL);

// Looks for Tally on this computer. Returns every one found with its open companies.
export async function locateTally(): Promise<Found[]> {
  const host = new URL(TALLY_URL).hostname;
  if (!/^(localhost|127\.0\.0\.1)$/.test(host)) return [];
  const found = await findTally(host);
  // A window that didn't answer this time may only be busy: what is known of it stays.
  for (const [company, url] of homes) if (found.some((f) => sameAddress(f.url, url))) homes.delete(company);
  const placed = new Set<string>();
  // A company open in two windows stays with the address in the settings.
  for (const f of [...found].sort((a, b) => Number(sameAddress(b.url, TALLY_URL)) - Number(sameAddress(a.url, TALLY_URL)))) {
    for (const c of f.companies) if (!placed.has(c.toLowerCase())) homes.set(c.toLowerCase(), f.url), placed.add(c.toLowerCase());
  }
  if (found.length > 0 && !found.some((f) => sameAddress(f.url, address))) address = found[0].url;
  return found;
}
const sameAddress = (a: string, b: string) => new URL(a).port === new URL(b).port;

const parser = new XMLParser({ ignoreAttributes: false });

export class TallyConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TallyConnectionError";
  }
}

export async function tallyRequest(request: string | ReadRequest): Promise<unknown> {
  if (typeof request === "string") return parseTallyResponse(await tallyRequestText(request));
  const text = await tallyRequestText(request.xml);
  const parsed = parseTallyResponse(text) as any;
  // Something other than Tally answering on this port is reported as it came.
  return parsed && "html" in parsed ? parsed : request.shape(text);
}

// Tally answers one request at a time; sent together, they compete and the later
// ones can time out. So they queue here, each with its own full time allowance.
let lastRequest: Promise<unknown> = Promise.resolve();

export function tallyRequestText(request: string): Promise<string> {
  const xml = addContext(request);
  const isWrite = xml.includes("<IMPORTDATA>");
  const answers = answersSoFar();
  if (isWrite) rememberSent(xml);
  const known = isWrite ? undefined : answers?.get(xml);
  if (known) return known;
  const answer = lastRequest.then(() => (isWrite ? sendWrite(xml) : send(xml)));
  lastRequest = answer.catch(() => undefined);
  if (!isWrite) answers?.set(xml, answer);
  return answer;
}

// A write longer than about 32,000 characters is sometimes answered with "Unknown
// Request": Tally couldn't read it, and did nothing. It depends on where in the
// request its parts fall. Seen live on real invoices: the same one failed at one
// position and was saved, complete, a few characters further on. Blank space around
// every 32,768 characters makes it rare; what is left is sent again, moved a little.
const BLOCK = 32768;
const MARGIN = 48;
export function clearOfEdges(xml: string): string {
  let out = xml;
  for (let edge = BLOCK; edge - MARGIN < out.length; edge += BLOCK) {
    // The last place before the edge where one element has ended and another begins.
    const before = out.slice(0, edge - MARGIN);
    const gaps = [...before.slice(-8000).matchAll(/<\/[\w:.]+>\s*(?=<)/g)];
    const last = gaps[gaps.length - 1];
    if (!last) continue;
    const at = Math.max(0, before.length - 8000) + last.index! + last[0].length;
    // A code such as &#4; may count as one character: the blank covers both ways.
    const codes = (before.slice(0, at).match(/&#?\w+;/g) ?? []).reduce((n, c) => n + c.length - 1, 0);
    out = out.slice(0, at) + " ".repeat(edge + codes + MARGIN - at) + out.slice(at);
  }
  return out;
}

// When something was last sent for saving; reports loaded earlier are then out of date.
let wroteAt = 0;
export const lastWrite = () => wroteAt;

async function sendWrite(xml: string): Promise<string> {
  // Asked from inside the queue, so these go straight out; what this call has
  // already asked isn't asked twice.
  await assertOpenHere(xml);
  const answers = answersSoFar();
  await assertAcceptable(xml, (request) => {
    const full = addContext(request);
    return answers?.get(full) ?? send(full);
  });
  const ask = (request: string) => send(addContext(request));
  // Kept first: a change that couldn't be taken back isn't made.
  const kept = await keepBefore(xml, ask);
  answers?.clear();
  wroteAt = Date.now();
  let answer = await send(clearOfEdges(xml), WRITE_TIMEOUT_MS);
  // Only on that exact answer, which means nothing was done. It comes back at once.
  for (let tries = 1; tries <= 60 && /<RESPONSE>\s*Unknown Request, cannot be processed\s*<\/RESPONSE>/.test(answer); tries++) {
    answer = await send(clearOfEdges(xml.replace("<REQUESTDATA>", () => `<REQUESTDATA>${" ".repeat(tries * 11 + (tries % 7))}`)), WRITE_TIMEOUT_MS);
  }
  await keepAfter(xml, answer, kept, ask).catch((err) =>
    addNote(`Saved in Tally, but not fully noted for undo_changes (${err instanceof Error ? err.message : String(err)}).`)
  );
  return answer;
}

// Asked for a company that isn't open, Tally answers from the one that is (seen
// live). So right before a save, the window it goes to has to have the company open.
async function assertOpenHere(xml: string): Promise<void> {
  const company = unescapeXml(/<SVCURRENTCOMPANY>([^<]*)</.exec(xml)?.[1] ?? "").trim();
  if (!company) return;
  const open = companiesIn(await send(LIST));
  if (!open.some((c) => c.trim().toLowerCase() === company.toLowerCase())) {
    throw new Error(`Nothing was sent to Tally: '${company}' isn't open at ${tallyAddress()} (open there: ${open.map((c) => `'${c}'`).join(", ") || "none"}).`);
  }
}

// Never connected, so nothing can have reached Tally.
const NOT_REACHED = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/;
const MAY_BE_SAVED =
  " TELL THE USER — this may ALREADY BE SAVED. Don't send it again: look for it first with search_vouchers (or get_ledgers for a master), once Tally answers. If it is there, it isn't in list_changes.";

async function send(xml: string, timeout = TIMEOUT_MS, again = true): Promise<string> {
  let res: Response;
  const url = tallyAddress();
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/xml;charset=utf-16" },
      // UTF-16 both ways: in UTF-8, Tally doesn't recognise some characters in
      // names (seen live: a non-breaking space) and returns them damaged.
      body: Buffer.from(xml, "utf16le"),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new TallyConnectionError(
        `Tally did not respond within ${timeout / 1000}s at ${url}. Is it busy or hung?` +
          (xml.includes("<IMPORTDATA>") ? MAY_BE_SAVED : "")
      );
    }
    const cause = err instanceof Error ? (err.cause as { code?: string; errors?: { code?: string }[] } | undefined) : undefined;
    const code = cause?.code ?? cause?.errors?.[0]?.code ?? "";
    if (code && !NOT_REACHED.test(code)) {
      // The connection broke off. A question can be asked again; a save can't.
      if (xml.includes("<IMPORTDATA>")) throw new TallyConnectionError(`The connection to Tally at ${url} broke off while saving (${code}).${MAY_BE_SAVED}`);
      if (again) return send(xml, timeout, false);
    }
    throw new TallyConnectionError(
      `Could not reach TallyPrime at ${url}${code ? ` (${code})` : ""}. Make sure TallyPrime is running and ` +
        `the HTTP gateway is enabled (F1 > Settings > Connectivity).`
    );
  }

  if (!res.ok) {
    throw new TallyConnectionError(`Tally HTTP error: ${res.status} ${res.statusText}`);
  }

  const encoding = /utf-16/i.test(res.headers.get("content-type") ?? "") ? "utf-16le" : "utf-8";
  const text = new TextDecoder(encoding).decode(await res.arrayBuffer());

  if (!text || text.trim() === "") {
    throw new TallyConnectionError(
      "Tally returned an empty response. This usually means no company is open in TallyPrime."
    );
  }

  return text;
}

export function parseTallyResponse(text: string): unknown {
  const parsed = parser.parse(text) as any;

  // Tally reports request-level errors inside the XML body itself, not via HTTP status.
  const lineError = parsed?.ENVELOPE?.BODY?.DATA?.LINEERROR ?? parsed?.ENVELOPE?.LINEERROR;
  if (lineError) {
    // "Could not find Company ''" (empty name) is Tally's generic response when the
    // process bound to TALLY_URL has no company open at all — confirmed live: this
    // happens when multiple tally.exe processes are running (e.g. a shared server with
    // several sessions) and whichever one happens to hold the configured port isn't the
    // one with a company loaded. A real "wrong company name" error has a non-empty name
    // between the quotes, so only match the empty-name case here.
    if (/could not find company\s*(['"])\1/i.test(String(lineError))) {
      throw new TallyConnectionError(
        `Tally responded but reports no company open at ${TALLY_URL} (got: "${lineError}"). ` +
          `This usually means the TallyPrime process this connector is talking to isn't the ` +
          `one you have open on screen — common when more than one TallyPrime process is ` +
          `running (e.g. a shared/terminal server, or an old window left open). Check what's ` +
          `actually listening on this port, or move your company's gateway to a different ` +
          `port (F1 > Settings > Connectivity) and update TALLY_URL to match.`
      );
    }
    throw new TallyConnectionError(`Tally reported an error: ${lineError}`);
  }

  return parsed;
}

export function buildCollectionXml(
  type: string,
  fields: CollectionField[],
  filters?: CollectionFilter[],
  dateRange?: { fromDate: string; toDate: string }
): ReadRequest {
  return masterList(type, fields, filters, dateRange);
}
