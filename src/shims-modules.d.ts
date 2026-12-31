declare module "vue-virtual-scroller" {
  import type { DefineComponent } from "vue";
  export const RecycleScroller: DefineComponent<any, any, any>;
  export const DynamicScroller: DefineComponent<any, any, any>;
  export const DynamicScrollerItem: DefineComponent<any, any, any>;
}

declare module "miscreant" {
  export interface IMACLike {
    reset(): this;
    clear(): void;
    update(data: Uint8Array): Promise<this>;
    finish(): Promise<Uint8Array>;
  }
  export interface ICTRLike {
    encryptCtr(iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array>;
    clear(): this;
  }
  export class WebCryptoProvider {
    importCTRKey(keyData: Uint8Array): Promise<ICTRLike>;
  }
  export class CMAC {
    static importKey(provider: WebCryptoProvider, keyData: Uint8Array): Promise<IMACLike>;
  }
  export class SIV {
    constructor(mac: IMACLike, ctr: ICTRLike);
    static importKey(
      keyData: Uint8Array,
      algorithm: string,
      provider?: unknown
    ): Promise<SIV>;
    seal(plaintext: Uint8Array, associatedData: Uint8Array[]): Promise<Uint8Array>;
    open(ciphertext: Uint8Array, associatedData: Uint8Array[]): Promise<Uint8Array>;
  }
}
