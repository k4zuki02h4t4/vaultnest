/**
 * Content transform layer between the engine and providers (PLAN.md 5.3).
 * With encryption OFF this is a pass-through. The encryption implementation
 * (beta, PLAN.md 13.5) plugs in here without touching the engine.
 */
export interface ContentTransform {
  readonly enabled: boolean;
  encode(plaintext: Uint8Array): Promise<Uint8Array>;
  decode(stored: Uint8Array): Promise<Uint8Array>;
}

export const passthroughTransform: ContentTransform = {
  enabled: false,
  async encode(plaintext: Uint8Array): Promise<Uint8Array> {
    return plaintext;
  },
  async decode(stored: Uint8Array): Promise<Uint8Array> {
    return stored;
  },
};
