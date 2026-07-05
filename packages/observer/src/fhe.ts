import { ethers } from "ethers";
import {
  createInstance,
  SepoliaConfig,
  type FhevmInstance,
} from "@zama-fhe/relayer-sdk/node";

import { config } from "./config";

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

export function handleToBytes32(handle: bigint): string {
  return "0x" + handle.toString(16).padStart(64, "0");
}

// ─── public decryption (ERC-7984 unwrap finalize) ────────────────────────────

export type PublicDecryption = {
  value: bigint;

  decryptionProof: string;
};

export async function publicDecryptHandle(
  handle: string,
): Promise<PublicDecryption> {
  const instance = await getInstance();
  const results = await instance.publicDecrypt([handle]);
  const out = results.clearValues as Record<string, string | number | bigint | boolean>;
  const raw = out[handle];
  if (raw === undefined) throw new Error("public decryption returned no value");
  return {
    value: BigInt(raw as string | number | bigint),
    decryptionProof: results.decryptionProof,
  };
}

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
