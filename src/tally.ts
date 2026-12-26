import { XMLParser } from "fast-xml-parser";
import { addContext } from "./context.js";
import { masterList, CollectionField, CollectionFilter, ReadRequest } from "./reads.js";

export type { CollectionField, CollectionFilter } from "./reads.js";

export const TALLY_URL = process.env.TALLY_URL ?? "http://localhost:9000";

const TIMEOUT_MS = 30_000;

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

export async function tallyRequestText(xml: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(TALLY_URL, {
      method: "POST",
      headers: { "Content-Type": "text/xml;charset=utf-16" },
      // UTF-16 both ways: in UTF-8, Tally doesn't recognise some characters in
      // names (seen live: a non-breaking space) and returns them damaged.
      body: Buffer.from(addContext(xml), "utf16le"),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new TallyConnectionError(
        `Tally did not respond within ${TIMEOUT_MS / 1000}s at ${TALLY_URL}. Is it busy or hung?`
      );
    }
    throw new TallyConnectionError(
      `Could not reach TallyPrime at ${TALLY_URL}. Make sure TallyPrime is running and ` +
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
