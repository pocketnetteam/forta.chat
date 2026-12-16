/* eslint-disable no-var */

/** Bastyon SDK global type declarations */

interface BitcoinLib {
  crypto: {
    sha256(data: Buffer): Buffer;
    hash160(data: Buffer): Buffer;
    ripemd160(data: Buffer): Buffer;
  };
  bip39: {
    validateMnemonic(mnemonic: string): boolean;
    mnemonicToSeedSync(mnemonic: string): Buffer;
    entropyToMnemonic(entropy: Buffer): string;
    generateMnemonic(): string;
  };
  bip32: {
    fromSeed(seed: Buffer): {
      derivePath(path: string): {
        toWIF(): string;
        privateKey: Buffer;
        publicKey: Buffer;
      };
    };
  };
  ECPair: {
    fromWIF(wif: string): { privateKey: Buffer; publicKey: Buffer; toWIF(): string };
    fromPrivateKey(buffer: Buffer): { privateKey: Buffer; publicKey: Buffer; toWIF(): string };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ecc: any;
  payments: {
    p2pkh(opts: { pubkey: Buffer }): { address: string };
    embed(opts: { data: Buffer[] }): { output: Buffer };
    [key: string]: (opts: { pubkey: Buffer }) => { address: string };
  };
  networks: {
    bitcoin: { pubKeyHash: number; scriptHash: number; wif: number };
    [key: string]: { pubKeyHash: number; scriptHash: number; wif: number };
  };
  TransactionBuilder: new (network?: unknown) => {
    addInput(txId: string, vout: number, sequence?: number | null, scriptPubKey?: Buffer): void;
    addOutput(address: string | Buffer, amount: number): void;
    sign(index: number, keyPair: { privateKey: Buffer; publicKey: Buffer }): void;
    build(): { toHex(): string; getId(): string; virtualSize(): number };
    setLockTime(n: number): void;
  };
}

interface PocketnetInstanceType {
  apiHandlers: { error: () => null; success: () => null };
  menuOpen: () => void;
  mobile: { supportimagegallery: () => null };
  options: {
    address: string;
    backmap: undefined;
    device: string;
    fingerPrint: string;
    firebase: string;
    fullName: string;
    imageServer: string;
    imageServerup1: string;
    imageStorage: string;
    listofnodes: null;
    listofproxies: Array<{ host: string; port: number; wss: number }>;
    localStoragePrefix: string;
    matrix: string;
    name: string;
    nav: { navPrefix: string };
    rtc: string;
    rtchttp: string;
    rtcws: string;
    server: string;
    url: string;
  };
  platform: {
    matrixchat: { link: () => null };
    sdk: {
      syncStorage: {
        eventListeners: Record<string, Record<string, (e: StorageEvent) => void>>;
        _storageHandler: ((e: StorageEvent) => void) | null;
        init(): void;
        off(eventType: string, lStorageProp: string): void;
        on(eventType: string, lStorageProp: string, callback: (e: StorageEvent) => void): void;
      };
      /** Extra wallet addresses (HD rotation / z-addresses) folded into
       *  unspent lookups by Actions SDK (Account.loadUnspents/makeTransaction).
       *  Chat has no wallet address rotation — always empty. */
      addresses: {
        storage: {
          addresses: string[];
          addressesobj: unknown[];
        };
      };
      /** Wallet API — only available when running inside Bastyon main app */
      wallet?: {
        txbase(
          inputs: string[],
          outputs: Array<{ address: string; amount: number }>,
          fees: number,
          feeDirection: string,
          callback: (err: unknown, inputs: unknown[], outputs: unknown[]) => void,
        ): void;
        embed(outputs: unknown[], message: string): void;
        saveTempInfoWallet(txId: string, inputs: unknown[], outputs: unknown[]): void;
      };
      /** Address API — only available when running inside Bastyon main app */
      address?: {
        pnet(): { address: string };
      };
      /** Node API — only available when running inside Bastyon main app */
      node?: {
        fee: {
          estimate(callback: (fees: { feerate: number }) => void): void;
        };
        transactions: {
          get: {
            canSpend(address: string, callback: (balance: number) => void): void;
          };
          create: {
            wallet(inputs: unknown[], outputs: unknown[]): { virtualSize(): number };
          };
          send(tx: unknown, callback: (txId: string, err?: unknown) => void): void;
          releaseCS(inputs: unknown[]): void;
          clearUnspents(txIds: string[]): void;
        };
      };
    };
    timeDifference: number;
    /** Interactive UI hooks used by Actions SDK — stubbed in chat */
    ui?: {
      captcha: (...args: unknown[]) => Promise<unknown>;
      support: (...args: unknown[]) => Promise<unknown>;
      edituserinfo: (...args: unknown[]) => Promise<unknown>;
    };
    whiteList: string[];
  };
  user: {
    address: { value: string | null };
    keys: (() => { privateKey: Buffer; publicKey: Buffer; sign?: (hash: Buffer) => Buffer }) | null;
    getstate?: () => number;
    signature?: (session?: string) => {
      nonce: string;
      signature: string;
      pubkey: string;
      address: string;
      v: number;
    };
  };
}

declare var bitcoin: BitcoinLib;
declare var Api: new (instance: PocketnetInstanceType) => {
  initIf(): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rpc(method: string, params?: unknown[], options?: { fnode?: string; node?: string; ex?: boolean }): Promise<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchauth(path: string, data?: unknown, options?: { proxy?: string }): Promise<any>;
  /** Unsigned proxy endpoint (e.g. `peertube/allservers`); resolves with the `data` field. */
  fetch(path: string, data?: unknown): Promise<unknown>;
  get: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    proxywithwallet(): Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    proxywithwalletls(): Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    byid(id: string): any;
    /** The proxy the ping picked (undefined before it). Its `api` holds the
     *  proxy endpoints; the peertube list is memoized inside api.js. */
    current(): { api: { peertubeserversList(): Promise<string[] | null | undefined> } } | undefined;
    /** Resolve the active proxy WSS endpoint. Returns either:
     *  - `{ url, proxy }` with `url = "wss://host:port"` for a real network proxy, or
     *  - `{ dummy, proxy }` when running against the in-process direct proxy
     *    (Bastyon Electron only — chat app never sees this branch). */
    currentwss(): Promise<
      | { url: string; proxy: { current?: { key?: string }; system?: unknown } }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      | { dummy: any; proxy: any }
    >;
  };
  wait: { ready(type: string, timeout: number): Promise<void> };
  ready: { use: boolean };
};
declare var Actions: new (instance: PocketnetInstanceType, api: InstanceType<typeof Api>) => {
  init(): void;
  prepare(): void;
  addAccount(address: string): void;
  addActionAndSendIfCan(info: unknown, arg: null, address: string): Promise<unknown>;
  /** The signed-in account's wallet state (null before addAccount). */
  getCurrentAccount?(): {
    updateUnspents(): Promise<unknown>;
    actualBalance(): { actual: number };
  } | null | undefined;
};
declare var pSDK: new (opts: {
  actions: InstanceType<typeof Actions>;
  api: InstanceType<typeof Api>;
  app: PocketnetInstanceType;
}) => {
  userInfo: {
    supportsVerifiedProfiles?: boolean;
    load(addresses: string[], light: boolean, reload: boolean, requireVerified: true): Promise<Record<string, Record<string, unknown>>>;
    load(addresses: string[], light?: boolean, reload?: boolean): Promise<void>;
    get(address: string): UserDataSDK;
  };
  myScore: {
    load(
      shareIds: string[],
      commentIds: string[],
      update?: boolean,
    ): Promise<Record<string, { posttxid?: string; cmntid?: string; value?: number | string } | undefined>>;
  };
  /** Collections (vendor sdk.js `self.collection`, objects are kit.js pCollection) */
  collection: {
    load(txids: string[], update?: boolean): Promise<unknown>;
    get(txid: string): import("@/shared/lib/bastyon-collection").BastyonCollectionRaw | null;
  };
  /** Posts (vendor sdk.js `self.share`, IndexedDB 'share'; objects are kit.js pShare) */
  share: {
    load(txids: string[], update?: boolean): Promise<unknown>;
    get(txid: string): PShareSDK | null;
  };
  /** Raw transactions (vendor sdk.js `self.transaction`, in-memory cache);
   *  rejects `{ code: -5 }` when the node doesn't know the txid. */
  transaction: {
    load(txid: string, update?: boolean): Promise<Record<string, unknown>>;
  };
};

/** kit.js pShare — a post as psdk keeps it (fields already decoded and XSS-cleaned). */
interface PShareSDK {
  txid: string;
  address: string;
  caption: string;
  /** Editor.js data for articles v2 (parsed object), plain text otherwise. */
  message: string | Record<string, unknown>;
  images: string[];
  tags: string[];
  url: string;
  settings: { v?: string; [key: string]: unknown };
  /** Original txid of a repost: a string, or `{ v: txid }` in some payloads. */
  repost: unknown;
  time: Date;
  score: number;
  scnt: number;
  myVal?: number;
  deleted?: boolean;
}
declare var UserInfo: new () => {
  name: { set(v: string): void };
  language: { set(v: string): void };
  about: { set(v: string): void };
  site: { set(v: string): void };
  image: { set(v: string): void };
  addresses: { set(v: string[]): void };
  ref: { set(v: unknown): void };
  keys: { set(v: unknown): void };
};
/** Pocketnet `accDel` transaction (kit.js): deletes the sender's account. */
declare var DeleteAccount: new () => object;
declare var superXSS: (value: string) => string;

interface UserDataSDK {
  about: string;
  addresses: string[];
  image: string;
  keys: unknown;
  language: string;
  name: string;
  ref: unknown;
  site: string;
  reputation?: number;
  subscribers_count?: number;
}

interface Window {
  POCKETNETINSTANCE: PocketnetInstanceType;
  /** Alias for POCKETNETINSTANCE (same object reference). The vendor Bastyon
   *  SDK (actions.js/api.js/sdk.js) reads a bare global `app` in several
   *  places instead of `parent.app`/`self.app` — must exist with `.platform`
   *  before Actions/Api/pSDK are constructed, or vendor calls like
   *  Account.loadUnspents() throw reading `app.platform.currentBlock`. */
  app: PocketnetInstanceType;
  testpocketnet: boolean;
  storage_tab: number;
}
