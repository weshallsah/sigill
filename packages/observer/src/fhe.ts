import { ethers } from "ethers";
import {
  createInstance,
  SepoliaConfig,
  type FhevmInstance,
} from "@zama-fhe/relayer-sdk/node";

import { config } from "./config";

/**
 * Zama FHEVM relayer-SDK wrapper for the observer (Node entry).
 *
 * Replaces the former @cofhe/sdk client. The node entry of @zama-fhe/relayer-sdk
 * does NOT require initSDK() (no browser WASM bootstrap); createInstance accepts
 * an RPC URL string for `network`. We use the prebuilt SepoliaConfig (the JS
 * config object) and only override `network`.
 *
 * Two responsibilities:
 *   - encrypt*  : build a bound, proven encrypted input for a contract call
 *                 (the 128-bit AES key passed to fulfillOrder, the 64-bit amount
 *                 passed to requestUnwrap).
 *   - userDecrypt* : decrypt a ciphertext handle the observer is ACL-authorized
 *                 for (encProductId / encPaid on Sigill, unwrap debit handle on
 *                 cUSDC). Uses a per-request EIP-712 grant — there is no on-chain
 *                 permit in Zama, unlike CoFHE's getOrCreateSelfPermit.
 */

let instancePromise: Promise<FhevmInstance> | null = null;

export async function getInstance(): Promise<FhevmInstance> {
  if (!instancePromise) {
    instancePromise = (async () => {
      return createInstance({ ...SepoliaConfig, network: config.rpcUrl });
    })().catch((e) => {
      instancePromise = null;
      throw e;
    });
  }
  return instancePromise;
}

// ─── encryption ──────────────────────────────────────────────────────────────

/** A single ciphertext handle (bytes32 hex) + its proof, ready to pass to a
 *  contract that calls FHE.fromExternal(handle, proof). The handle MUST be
 *  consumed by `contractAddress` and the tx MUST be sent by `userAddress`. */
export type EncryptedInput128 = {
  handle: string;
  inputProof: string;
};

function toHex(bytes: Uint8Array | string): string {
  return typeof bytes === "string"
    ? bytes.startsWith("0x")
      ? bytes
      : "0x" + bytes
    : ethers.hexlify(bytes);
}

/** Encrypt a 128-bit value (the AES key) bound to (contractAddress, userAddress). */
export async function encrypt128(
  contractAddress: string,
  userAddress: string,
  value: bigint,
): Promise<EncryptedInput128> {
  const instance = await getInstance();
  const enc = await instance
    .createEncryptedInput(contractAddress, userAddress)
    .add128(value)
    .encrypt();
  return { handle: toHex(enc.handles[0]!), inputProof: toHex(enc.inputProof) };
}

/** Encrypt a 64-bit value (an unwrap amount) bound to (contractAddress, userAddress). */
export async function encrypt64(
  contractAddress: string,
  userAddress: string,
  value: bigint,
): Promise<EncryptedInput128> {
  const instance = await getInstance();
  const enc = await instance
    .createEncryptedInput(contractAddress, userAddress)
    .add64(value)
    .encrypt();
  return { handle: toHex(enc.handles[0]!), inputProof: toHex(enc.inputProof) };
}

// ─── user decryption (EIP-712, no on-chain permit) ───────────────────────────

type DecryptAuth = {
  user: string;
  contracts: string[];
  privateKey: string;
  publicKey: string;
  signature: string; // 0x-stripped, as userDecrypt expects
  startTimestamp: number;
  durationDays: number;
};

// One auth grant per (user, contract-set) for the lifetime of the process, so
// we build+sign the EIP-712 once per contract set instead of on every decrypt
// (mirrors the browser reference caching per session).
const authCache = new Map<string, DecryptAuth>();

function cacheKey(user: string, contracts: string[]): string {
  return (
    user.toLowerCase() +
    "|" +
    [...contracts].map((c) => c.toLowerCase()).sort().join(",")
  );
}

async function getAuth(
  wallet: ethers.Wallet,
  contracts: string[],
): Promise<DecryptAuth> {
  const user = await wallet.getAddress();
  const key = cacheKey(user, contracts);
  const existing = authCache.get(key);
  if (existing) return existing;

  const instance = await getInstance();
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 365;
  const eip712 = instance.createEIP712(publicKey, contracts, startTimestamp, durationDays);

  // Sign ONLY the UserDecryptRequestVerification type so ethers doesn't
  // re-encode the EIP712Domain.
  const signature = await wallet.signTypedData(
    eip712.domain as unknown as ethers.TypedDataDomain,
    {
      UserDecryptRequestVerification:
        eip712.types.UserDecryptRequestVerification as unknown as ethers.TypedDataField[],
    },
    eip712.message as unknown as Record<string, unknown>,
  );

  const auth: DecryptAuth = {
    user,
    contracts,
    privateKey,
    publicKey,
    signature: signature.replace(/^0x/, ""),
    startTimestamp,
    durationDays,
  };
  authCache.set(key, auth);
  return auth;
}

/** Convert a uint256 ciphertext handle (as emitted/returned on-chain) to the
 *  bytes32 hex string the relayer SDK expects. */
export function handleToBytes32(handle: bigint): string {
  return "0x" + handle.toString(16).padStart(64, "0");
}

/**
 * Decrypt a single ciphertext handle the observer is ACL-authorized for.
 * @param handle uint256 ciphertext handle (from a contract view / event).
 * @param contractAddress the contract that allowThis'd the handle — Sigill for
 *   order handles (encProductId / encPaid), cUSDC for unwrap debit handles.
 */
export async function userDecryptHandle(
  wallet: ethers.Wallet,
  handle: bigint,
  contractAddress: string,
): Promise<bigint> {
  const instance = await getInstance();
  const contracts = [contractAddress];
  const auth = await getAuth(wallet, contracts);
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
  const out = results as Record<string, string | number | bigint | boolean>;
  return BigInt(out[handleHex] as string | number | bigint);
}
