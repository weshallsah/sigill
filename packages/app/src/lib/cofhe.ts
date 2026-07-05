"use client";

/**
 * Zama FHEVM relayer-SDK wrapper. Replaces the previous @cofhe/sdk client.
 *
 * The SDK ships a WASM bundle (TFHE) that must be loaded once via `initSDK()`
 * before `createInstance(...)` wires it to the injected wallet using the
 * prebuilt `SepoliaConfig` (Ethereum Sepolia). Everything is browser-only, so
 * this module must only ever be imported from `"use client"` components.
 *
 * Public surface (kept deliberately close to the old cofhe wrapper so call
 * sites change minimally):
 *   - `ensureCofheConnected(publicClient, walletClient)` → returns a small
 *     client object with `encryptAmounts(...)` and `decryptHandle(...)`. It is
 *     idempotent per connected address: the instance is created once, and the
 *     EIP-712 user-decrypt authorization is cached per (address, contract-set)
 *     so the wallet only prompts once per session (replacing cofhe's
 *     `getOrCreateSelfPermit`).
 */
import { toHex } from "viem";
import type { PublicClient, WalletClient } from "viem";
import type { FhevmInstance } from "@zama-fhe/relayer-sdk/web";

// ───── singleton instance ────────────────────────────────────────────────

let instancePromise: Promise<FhevmInstance> | null = null;

async function getInstance(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      // Dynamic import: the relayer-sdk web bundle touches browser-only globals
      // (`self`, `indexedDB`, WASM) at module-evaluation time, so it must never
      // be evaluated during SSR/static prerendering. Importing it lazily inside
      // this browser-only code path keeps it out of the server bundle.
      const { initSDK, createInstance, SepoliaConfig } = await import(
        "@zama-fhe/relayer-sdk/web"
      );
      await initSDK();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ethereum = (globalThis as any).window?.ethereum;
      if (!ethereum) throw new Error("No injected wallet found (window.ethereum).");
      // The Zama relayer verifier/KMS contracts in SepoliaConfig only exist on
      // Ethereum Sepolia (11155111). If the wallet is on another chain, the SDK
      // calls eip712Domain() on addresses with no code and ethers throws
      // BAD_DATA (value="0x"). Prompt the wallet to switch (adding the chain if
      // it isn't known) before creating the instance.
      const SEPOLIA_HEX = "0xaa36a7"; // 11155111
      const chainIdHex: string = await ethereum.request({ method: "eth_chainId" });
      if (chainIdHex.toLowerCase() !== SEPOLIA_HEX) {
        try {
          await ethereum.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId: SEPOLIA_HEX }],
          });
        } catch (err: unknown) {
          // 4902 = chain unknown to the wallet; add it, then it's selected.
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
  /** 0x-prefixed bytes32 handles, one per added value, in add order. */
  handles: `0x${string}`[];
  /** 0x-prefixed proof covering all handles in this batch. */
  inputProof: `0x${string}`;
};

/**
 * Encrypt a list of 64-bit values as a single batched input bound to
 * `(contractAddress, userAddress)`. Returns the per-value handles and the
 * single proof, ready to pass to a contract that calls
 * `FHE.fromExternal(handle, proof)`. The handles MUST be consumed by the exact
 * `contractAddress` and the tx MUST be sent by `userAddress`, or the proof
 * check fails.
 */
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

function authCovers(auth: DecryptAuth, user: string, contracts: string[]): boolean {
  if (auth.user.toLowerCase() !== user.toLowerCase()) return false;
  const have = auth.contracts.map((c) => c.toLowerCase());
  return contracts.every((c) => have.includes(c.toLowerCase()));
}

/** Clears the cached decryption authorization (e.g. on account/network change). */
export function resetDecryptAuth() {
  cachedAuth = null;
}

async function getAuth(
  walletClient: WalletClient,
  user: `0x${string}`,
  contracts: string[],
): Promise<DecryptAuth> {
  if (cachedAuth && authCovers(cachedAuth, user, contracts)) return cachedAuth;

  const instance = await getInstance();
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 365;
  const eip712 = instance.createEIP712(publicKey, contracts, startTimestamp, durationDays);

  // Sign ONLY the UserDecryptRequestVerification type so viem doesn't re-encode
  // the EIP712Domain into the typed-data hash.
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
  return cachedAuth;
}

/** Convert a uint256/bigint ciphertext handle to the 0x bytes32 hex form. */
export function handleToBytes32(v: bigint | string | number): `0x${string}` {
  return ("0x" + BigInt(v).toString(16).padStart(64, "0")) as `0x${string}`;
}

/**
 * Decrypt a single ciphertext handle the connected user is ACL-authorized for.
 * @param handle      the ciphertext handle (uint256/bigint from event/view).
 * @param contractAddress the contract that holds (allowThis'd) the handle —
 *                    Sigill for order/quote handles, cUSDC for balances/allowances.
 * @param walletClient connected wallet, used for the one-time EIP-712 signature.
 */
async function decryptHandle(
  handle: bigint,
  contractAddress: string,
  walletClient: WalletClient,
): Promise<bigint> {
  const user = walletClient.account?.address;
  if (!user) throw new Error("wallet not connected");

  const instance = await getInstance();
  const contracts = [contractAddress];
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

// ───── client facade ───────────────────────────────────────────────────────

export type ZamaClient = {
  /** Address this client is connected for. */
  address: `0x${string}`;
  /** Encrypt 64-bit values as one batched input bound to (contract, user). */
  encryptAmounts: (
    contractAddress: string,
    values: bigint[],
  ) => Promise<EncryptedBatch>;
  /** Decrypt a handle the user is ACL-authorized for, on `contractAddress`. */
  decryptHandle: (
    handle: bigint,
    contractAddress: string,
  ) => Promise<bigint>;
};

let connectedFor: string | null = null;

/**
 * Connects the singleton FHEVM instance and returns a small client facade.
 * Idempotent per address — repeated calls for the same wallet reuse the
 * instance + cached decrypt authorization. The `publicClient` arg is kept for
 * call-site signature compatibility with the old cofhe wrapper; the SDK reads
 * the network through `window.ethereum` directly.
 */
export async function ensureCofheConnected(
  _publicClient: PublicClient,
  walletClient: WalletClient,
): Promise<ZamaClient> {
  const address = walletClient.account?.address;
  if (!address) throw new Error("wallet not connected");

  // Force the instance to be created (loads WASM, fetches keys).
  await getInstance();
  if (connectedFor !== address) {
    // New wallet — drop any cached decrypt authorization from a prior account.
    resetDecryptAuth();
    connectedFor = address;
  }

  return {
    address,
    encryptAmounts: (contractAddress, values) =>
      encryptAmounts(contractAddress, address, values),
    decryptHandle: (handle, contractAddress) =>
      decryptHandle(handle, contractAddress, walletClient),
  };
}
