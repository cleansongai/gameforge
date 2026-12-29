// The two Node globals the studio code touches.
export const process = { env: {} as Record<string, string | undefined>, pid: 1 };
export const Buffer = { byteLength: (s: string) => new TextEncoder().encode(s).length };
