import { Redacted } from "effect";
import { tokenCipher } from "../token-cipher";

export const testCipher = (identity = "user-a", fill = 1) =>
  tokenCipher(Redacted.make(new Uint8Array(32).fill(fill)), identity);
