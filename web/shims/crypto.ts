export const randomUUID = () => crypto.randomUUID();
export function randomBytes(n: number) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return { toString: (_enc?: string) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("") };
}
export default { randomUUID, randomBytes };
