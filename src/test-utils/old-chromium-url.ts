/**
 * `URL` as it is in Chromium before version 130, and with it in the WebView of many
 * phones: a link with a scheme it does not know has no host, everything up to the query
 * is its path. Copied from what a WebView 125 answers:
 * `forta://room/!a:b?x=1` → hostname "", pathname "//room/!a:b", search "?x=1".
 * Node, and so every test, follows the newer standard.
 */
export class OldChromiumUrl extends URL {
  constructor(url: string | URL, base?: string | URL) {
    super(url, base);
    const path = /^(?!https?:|wss?:|ftp:|file:)[^:]+:([^?#]*)/.exec(this.href)?.[1];
    if (path === undefined) return;
    for (const part of ["username", "password", "host", "hostname", "port"]) {
      Object.defineProperty(this, part, { value: "" });
    }
    Object.defineProperty(this, "pathname", { value: path });
  }
}
