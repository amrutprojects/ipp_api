import { decryptAadhaar, encryptAadhaar } from './aadhaar';

/*
 * A secret kept for later use, such as a staff member's password in an external application (External Integration): with
 * the same AES-256-GCM and the same key as the Aadhaar number (AADHAAR_DATA_KEY), as the program decided (2026-12-17), so
 * the deploy needs no new key. Stored as iv(12) | tag(16) | ciphertext; a blob changed by hand fails to open (the tag).
 * The plaintext is never stored, logged or sent to the browser; it is opened only to sign the user in.
 */
export const encryptSecret = (plain: string): Buffer => encryptAadhaar(plain);
export const decryptSecret = (blob: Buffer): string => decryptAadhaar(blob);
