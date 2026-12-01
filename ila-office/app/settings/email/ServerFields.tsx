"use client";
import { useState } from "react";

/** The choice between Google and another mail server; the server name and port show for the latter only. */
export function ServerFields({ provider, host, port }: { provider: "gmail" | "smtp"; host: string; port: number }) {
  const [value, setValue] = useState(provider);
  return (
    <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_120px]">
      <label className="block"><span className="label">Mail service</span>
        <select name="provider" value={value} onChange={(e) => setValue(e.target.value === "smtp" ? "smtp" : "gmail")} className="input">
          <option value="gmail">Google Workspace / Gmail</option>
          <option value="smtp">Another mail server (SMTP)</option>
        </select>
      </label>
      {value === "smtp" && (
        <>
          <label className="block"><span className="label">Server</span><input name="host" defaultValue={host} required className="input" placeholder="smtp.example.com" /></label>
          <label className="block"><span className="label">Port</span><input name="port" type="number" defaultValue={port || 465} min={1} max={65535} required className="input" /></label>
        </>
      )}
    </div>
  );
}
