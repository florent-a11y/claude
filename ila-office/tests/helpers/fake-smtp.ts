import net from "node:net";

export interface FakeMessage { from: string; to: string[]; data: string }

/**
 * A mail server for tests: speaks just enough SMTP on a local port to accept a sign-in (AUTH PLAIN or LOGIN) and
 * messages, and keeps what it received. A wrong password is refused the way Google refuses one (535).
 */
export async function fakeSmtp(password: string): Promise<{ port: number; messages: FakeMessage[]; logins: string[]; close: () => Promise<void> }> {
  const messages: FakeMessage[] = [];
  const logins: string[] = [];
  const decode = (s: string) => Buffer.from(s.trim(), "base64").toString("utf8");
  const server = net.createServer((sock) => {
    let state: "cmd" | "data" | "user" | "pass" = "cmd";
    let buf = "", user = "";
    let cur: FakeMessage = { from: "", to: [], data: "" };
    const say = (line: string) => sock.write(`${line}\r\n`);
    const auth = (u: string, p: string) => { if (p === password) { logins.push(u); say("235 2.7.0 Accepted"); } else say("535 5.7.8 Username and Password not accepted"); };
    const command = (line: string) => {
      if (state === "user") { user = decode(line); state = "pass"; return say("334 UGFzc3dvcmQ6"); }
      if (state === "pass") { state = "cmd"; return auth(user, decode(line)); }
      const up = line.toUpperCase();
      if (up.startsWith("EHLO") || up.startsWith("HELO")) return sock.write("250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 20000000\r\n");
      if (up.startsWith("AUTH PLAIN")) { const [, u, p] = decode(line.slice(10)).split("\0"); return auth(u ?? "", p ?? ""); }
      if (up.startsWith("AUTH LOGIN")) { state = "user"; return say("334 VXNlcm5hbWU6"); }
      if (up.startsWith("MAIL FROM:")) { cur = { from: (/<([^>]*)>/.exec(line)?.[1] ?? ""), to: [], data: "" }; return say("250 OK"); }
      if (up.startsWith("RCPT TO:")) { cur.to.push(/<([^>]*)>/.exec(line)?.[1] ?? ""); return say("250 OK"); }
      if (up === "DATA") { state = "data"; return say("354 Go ahead"); }
      if (up === "RSET" || up === "NOOP") return say("250 OK");
      if (up === "QUIT") { say("221 Bye"); return sock.end(); }
      say("502 Not implemented");
    };
    const pump = () => {
      for (;;) {
        if (state === "data") {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          cur.data = buf.slice(0, end); buf = buf.slice(end + 5);
          messages.push(cur); state = "cmd"; say("250 2.0.0 Queued");
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        command(line);
      }
    };
    sock.on("data", (chunk) => { buf += chunk.toString("utf8"); pump(); });
    sock.on("error", () => undefined);
    say("220 fake ESMTP ready");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { port, messages, logins, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
