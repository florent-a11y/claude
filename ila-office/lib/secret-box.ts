import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { twoFactorKeyMaterials } from "./two-factor";

/**
 * Secrets the application has to use itself and therefore cannot hash: the password of the mailbox it sends from.
 * Kept encrypted (AES-256-GCM) under a key derived from `TWO_FACTOR_KEY` (else `SESSION_SECRET`), with its own
 * derivation label, so a copy of the database alone does not give the secret away and the key of one purpose is
 * never the key of another. A value sealed under an earlier key still opens (`twoFactorKeyMaterials`).
 */
function keyFrom(material: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", material, "ila-office", `secret-box:${purpose}:v1`, 32));
}

/** `s1.<iv>.<tag>.<ciphertext>`, base64url. */
export function sealText(text: string, purpose: string, material: string = twoFactorKeyMaterials()[0]): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(material, purpose), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return ["s1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

/** The text back, or null when it was sealed for another purpose, under another key, or has been altered. */
export function openText(sealed: string, purpose: string, materials: string[] = twoFactorKeyMaterials()): string | null {
  const [version, iv, tag, body] = sealed.split(".");
  if (version !== "s1" || !iv || !tag || body === undefined) return null;
  for (const material of materials) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", keyFrom(material, purpose), Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    } catch { /* try the next key */ }
  }
  return null;
}
