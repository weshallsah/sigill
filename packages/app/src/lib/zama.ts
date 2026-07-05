"use client";
import { toHex } from "viem";
import type { PublicClient, WalletClient } from "viem";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";
import { addresses } from "@/lib/contracts";

// ───── singleton instance ────────────────────────────────────────────────

let instancePromise: Promise<FhevmInstance> | null = null;

async function getInstance(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      const { initSDK, createInstance, SepoliaConfig } = await import(
        "@zama-fhe/relayer-sdk/web"
      );
      await initSDK();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ethereum = (globalThis as any).window?.ethereum;
      if (!ethereum) throw new Error("No injected wallet found (window.ethereum).");

      const SEPOLIA_HEX = "0xaa36a7"; // 11155111
      const chainIdHex: string = await ethereum.request({ method: "eth_chainId" });
      if (chainIdHex.toLowerCase() !== SEPOLIA_HEX) {
        try {
          await ethereum.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId: SEPOLIA_HEX }],
          });
        } catch (err: unknown) {
          if ((err as { code?: number })?.code === 4902) {
            await ethereum.request({
              method: "wallet_addEthereumChain",
              params: [
                {
                  chainId: SEPOLIA_HEX,
                  chainName: "Ethereum Sepolia",
                  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
                  rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"],
                  blockExplorerUrls: ["https://sepolia.etherscan.io"],
                },
              ],
            });
          } else {
            throw new Error(
              `Please switch your wallet to Ethereum Sepolia (chainId 11155111). ` +
                `Current chainId is ${parseInt(chainIdHex, 16)}.`,
            );
          }
        }
      }
      return createInstance({ ...SepoliaConfig, network: ethereum });
    })().catch((e) => {
      // Allow a later retry if init fails.
      instancePromise = null;
      throw e;
    });
  }
  return instancePromise;
}

// ───── encryption ─────────────────────────────────────────────────────────

export type EncryptedBatch = {
  handles: `0x${string}`[];

  inputProof: `0x${string}`;
};

async function encryptAmounts(
  contractAddress: string,
  userAddress: string,
  values: bigint[],
): Promise<EncryptedBatch> {
  const instance = await getInstance();
  const input = instance.createEncryptedInput(contractAddress, userAddress);
  for (const v of values) input.add64(v);
  const enc = await input.encrypt();
  return {
    handles: enc.handles.map((h) => toHex(h)),
    inputProof: toHex(enc.inputProof),
  };
}

// ───── user-decryption authorization (EIP-712) ─────────────────────────────

type DecryptAuth = {
  user: string;
  contracts: string[];
  privateKey: string;
  publicKey: string;
  signature: string; // 0x-stripped, as userDecrypt expects
  startTimestamp: number;
  durationDays: number;
};

let cachedAuth: DecryptAuth | null = null;

const AUTH_STORAGE_PREFIX = "sigill.decryptAuth.v1.";

function authStorageKey(user: string): string {
  return AUTH_STORAGE_PREFIX + user.toLowerCase();
}

function authExpired(auth: DecryptAuth): boolean {
  const expiresAt = auth.startTimestamp + auth.durationDays * 86_400;

  return Math.floor(Date.now() / 1000) > expiresAt - 3600;
}

function loadStoredAuth(user: string): DecryptAuth | null {
  try {
    const raw = globalThis.localStorage?.getItem(authStorageKey(user));
    if (!raw) return null;
    const auth = JSON.parse(raw) as DecryptAuth;
    if (authExpired(auth)) {
      globalThis.localStorage?.removeItem(authStorageKey(user));
      return null;
    }
    return auth;
  } catch {
    return null;
  }
}

function storeAuth(auth: DecryptAuth) {
  try {
    globalThis.localStorage?.setItem(authStorageKey(auth.user), JSON.stringify(auth));
  } catch {
  }
}

function authCovers(auth: DecryptAuth, user: string, contracts: string[]): boolean {
  if (auth.user.toLowerCase() !== user.toLowerCase()) return false;
  if (authExpired(auth)) return false;
  const have = auth.contracts.map((c) => c.toLowerCase());
  return contracts.every((c) => have.includes(c.toLowerCase()));
}

export function resetDecryptAuth() {
  if (cachedAuth) {
    try {
      globalThis.localStorage?.removeItem(authStorageKey(cachedAuth.user));
    } catch {
      /* ignore */
    }
  }
  cachedAuth = null;
}

async function getAuth(
  walletClient: WalletClient,
  user: `0x${string}`,
  contracts: string[],
): Promise<DecryptAuth> {
  if (cachedAuth && authCovers(cachedAuth, user, contracts)) return cachedAuth;

  const stored = loadStoredAuth(user);
  if (stored && authCovers(stored, user, contracts)) {
    cachedAuth = stored;
    return stored;
  }

  const instance = await getInstance();
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 365;
  const eip712 = instance.createEIP712(publicKey, contracts, startTimestamp, durationDays);

  const signature = await walletClient.signTypedData({
    account: user,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    domain: eip712.domain as any,
    types: {
      UserDecryptRequestVerification:
        eip712.types.UserDecryptRequestVerification as unknown as {
          name: string;
          type: string;
        }[],
    },
    primaryType: "UserDecryptRequestVerification",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    message: eip712.message as any,
  });

  cachedAuth = {
    user,
    contracts,
    privateKey,
    publicKey,
    signature: signature.replace(/^0x/, ""),
    startTimestamp,
    durationDays,
  };
  storeAuth(cachedAuth);
  return cachedAuth;
}

export function handleToBytes32(v: bigint | string | number): `0x${string}` {
  return ("0x" + BigInt(v).toString(16).padStart(64, "0")) as `0x${string}`;
}

async function decryptHandle(
  handle: bigint,
  contractAddress: string,
  walletClient: WalletClient,
): Promise<bigint> {
  const user = walletClient.account?.address;
  if (!user) throw new Error("wallet not connected");

  const instance = await getInstance();

  const contracts: string[] = [];
  for (const a of [addresses.sigill, addresses.cUSDC, contractAddress]) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) continue;
    if (!contracts.some((c) => c.toLowerCase() === a.toLowerCase())) contracts.push(a);
  }
  const auth = await getAuth(walletClient, user, contracts);
  const handleHex = handleToBytes32(handle);

  const results = await instance.userDecrypt(
    [{ handle: handleHex, contractAddress }],
    auth.privateKey,
    auth.publicKey,
    auth.signature,
    auth.contracts,
    auth.user,
    auth.startTimestamp,
    auth.durationDays,
  );
  const out = results as unknown as Record<string, string | number | bigint | boolean>;
  return BigInt(out[handleHex] as string | number | bigint);
}

// ───── public decryption (unwrap finalize) ─────────────────────────────────

export type PublicDecryption = {
  /** Cleartext value of the handle. */
  value: bigint;

  decryptionProof: `0x${string}`;
};

async function publicDecryptHandle(
  handle: `0x${string}`,
): Promise<PublicDecryption> {
  const instance = await getInstance();
  const results = await instance.publicDecrypt([handle]);
  const out = results.clearValues as Record<string, string | number | bigint | boolean>;
  const raw = out[handle];
  if (raw === undefined) throw new Error("public decryption returned no value");
  return { value: BigInt(raw as string | number | bigint), decryptionProof: results.decryptionProof };
}

// ───── client facade ───────────────────────────────────────────────────────

export type ZamaClient = {
  /** Address this client is connected for. */
  address: `0x${string}`;

  encryptAmounts: (
    contractAddress: string,
    values: bigint[],
  ) => Promise<EncryptedBatch>;

  decryptHandle: (
    handle: bigint,
    contractAddress: string,
  ) => Promise<bigint>;

  publicDecrypt: (handle: `0x${string}`) => Promise<PublicDecryption>;
};

let connectedFor: string | null = null;

export async function ensureZamaConnected(
  _publicClient: PublicClient,
  walletClient: WalletClient,
): Promise<ZamaClient> {
  const address = walletClient.account?.address;
  if (!address) throw new Error("wallet not connected");

  await getInstance();
  if (connectedFor !== address) {
    resetDecryptAuth();
    connectedFor = address;
  }

  return {
    address,
    encryptAmounts: (contractAddress, values) =>
      encryptAmounts(contractAddress, address, values),
    decryptHandle: (handle, contractAddress) =>
      decryptHandle(handle, contractAddress, walletClient),
    publicDecrypt: (handle) => publicDecryptHandle(handle),
  };
}
