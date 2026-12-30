import { connect } from "node:net";

// Finds the ports TallyPrime answers on, on this computer. Every Tally window has
// its own port, and it changes when another program takes it.

// The companies open in one Tally window.
export const LIST =
  '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>PNPCMCPOpen</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES><TDL><TDLMESSAGE><COLLECTION NAME="PNPCMCPOpen"><TYPE>Company</TYPE><FETCH>Name</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>';

export type Found = { url: string; companies: string[] };

// Tally starts at port 9000 and people move it up a little. Trying these takes a
// few milliseconds; asking Windows which program has which port took up to a
// minute on a busy server.
const PORTS = Array.from({ length: 100 }, (_, i) => 9000 + i);

function answers(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: host === "localhost" ? "127.0.0.1" : host, port });
    const end = (yes: boolean) => {
      socket.destroy();
      done(yes);
    };
    socket.setTimeout(700, () => end(false));
    socket.on("connect", () => end(true));
    socket.on("error", () => end(false));
  });
}

async function tallyPorts(host: string): Promise<number[]> {
  const open = await Promise.all(PORTS.map((p) => answers(host, p)));
  return PORTS.filter((_, i) => open[i]);
}

export function companiesIn(text: string): string[] {
  return [...text.matchAll(/<COMPANY NAME="([^"]*)"/g)].map((m) => m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&"));
}

export async function findTally(host: string): Promise<Found[]> {
  const all = await Promise.all(
    (await tallyPorts(host)).map(async (port) => {
      const url = `http://${host}:${port}`;
      try {
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "text/xml;charset=utf-16" }, body: Buffer.from(LIST, "utf16le"), signal: AbortSignal.timeout(6000) });
        const bytes = Buffer.from(await res.arrayBuffer());
        const text = bytes[1] === 0 ? bytes.toString("utf16le") : bytes.toString("utf8");
        return /<ENVELOPE>/.test(text) ? { url, companies: companiesIn(text) } : undefined;
      } catch {
        return undefined;
      }
    })
  );
  return all.filter((f): f is Found => !!f && f.companies.length > 0);
}
