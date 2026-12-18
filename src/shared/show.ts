export const TAGS = /\s*(?:\[[^\]]*\]|\{[^}]*\})/g;

export const showKey = (name: string) =>
  name
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .replaceAll(TAGS, " ")
    .replaceAll(/\(((?:19|20)\d{2})\)/g, " ")
    .toLowerCase()
    .replaceAll(/['’]/g, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
