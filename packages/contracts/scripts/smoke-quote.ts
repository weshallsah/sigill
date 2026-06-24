/**
 * Smoke test for a freshly deployed Sigill against a live Zama FHEVM chain.
 *
 * Confirms @fhevm/solidity contracts + @zama-fhe/relayer-sdk client interop
 * end-to-end: encrypt externalEuint64 inputs locally (productId + amount under
 * one inputProof), send quoteOrder, decode the OrderQuoted event, user-decrypt
 * expectedTotalHandle, verify the math.
 *
 *   npx hardhat run scripts/smoke-quote.ts --network eth-sepolia
 *
 * Requires Sigill + cUSDC already deployed (deployments/<network>.json) and an
 * observer registered. No on-chain spend beyond gas.
 *
 * Runs under @fhevm/hardhat-plugin (the hardhat `fhevm` object):
 *   - one fhevm.initializeCLIApi() bootstraps the relayer on a live network.
 *   - fhevm.createEncryptedInput(sigill, buyer).add64(v).encrypt() →
 *     { handles, inputProof }.
 *   - fhevm.userDecryptEuint(FhevmType.euint64, handleBytes32, sigill, buyer)
 *     reads a handle the buyer holds ACL on.
 */
import hre from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { getDeployment } from "../tasks/utils";

const SUPPORTED_NETWORKS: Record<string, number> = {
  "eth-sepolia": 11155111,
  "arb-sepolia": 421614,
};

const PRODUCT_ID = 1n;
const AMOUNT_USDC = 10_000_000n; // 10 USDC

function toBytes32(handle: bigint): string {
  return "0x" + handle.toString(16).padStart(64, "0");
}

async function main() {
  const { ethers, fhevm, network } = hre;
  const chainId = SUPPORTED_NETWORKS[network.name];
  if (chainId === undefined) throw new Error(`unsupported network ${network.name}`);

  const sigillAddr = getDeployment(network.name, "Sigill");
  if (!sigillAddr) throw new Error(`no Sigill deployment for ${network.name}`);

  // Required once before any FHE op on a live network (relayer bootstrap).
  await fhevm.initializeCLIApi();

  const signers = await ethers.getSigners();
  const buyer = signers[0];
  const observer = signers[1] ?? signers[0]; // works if PRIVATE_KEY == OBSERVER_PRIVATE_KEY
  console.log(`Buyer:    ${buyer.address}`);
  console.log(`Observer: ${observer.address}`);
  console.log(`Sigill:   ${sigillAddr}\n`);

  console.log("encrypting inputs (productId + amount)...");
  const enc = await fhevm
    .createEncryptedInput(sigillAddr, buyer.address)
    .add64(PRODUCT_ID)
    .add64(AMOUNT_USDC)
    .encrypt();
  console.log("  done\n");

  const sigill = await ethers.getContractAt("Sigill", sigillAddr, buyer);

  console.log("submitting quoteOrder...");
  const tx = await (sigill as any).quoteOrder(
    enc.handles[0],
    observer.address,
    enc.handles[1],
    enc.inputProof,
  );
  const receipt = await tx.wait();
  console.log(`  tx: ${receipt.hash}`);
  console.log(`  block ${receipt.blockNumber}, gas ${receipt.gasUsed}\n`);

  const log = receipt.logs.find((l: any) => {
    try {
      return sigill.interface.parseLog(l)?.name === "OrderQuoted";
    } catch {
      return false;
    }
  });
  if (!log) throw new Error("OrderQuoted event not in receipt");
  const ev = sigill.interface.parseLog(log)!;
  const pendingId = ev.args.pendingId as bigint;
  const productIdHandle = ev.args.productIdHandle as bigint;
  const expectedTotalHandle = ev.args.expectedTotalHandle as bigint;
  const expiresAt = ev.args.expiresAt as bigint;
  console.log(`OrderQuoted:`);
  console.log(`  pendingId=${pendingId}`);
  console.log(`  productIdHandle=${productIdHandle}`);
  console.log(`  expectedTotalHandle=${expectedTotalHandle}`);
  console.log(`  expiresAt=${expiresAt}\n`);

  if (productIdHandle === 0n)
    throw new Error("productIdHandle = 0 (encryption didn't land)");
  if (expectedTotalHandle === 0n)
    throw new Error("expectedTotalHandle = 0 (FHE compute didn't land)");

  console.log("decrypting expectedTotalHandle via userDecryptEuint...");
  let decrypted: bigint | null = null;
  for (let i = 1; i <= 12 && decrypted === null; i++) {
    try {
      const r = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        toBytes32(expectedTotalHandle),
        sigillAddr,
        buyer,
      );
      if (r !== undefined && r !== null) decrypted = BigInt(r);
    } catch (err) {
      if (i === 12) console.log(`  failed after 12 tries:`, err);
    }
    if (decrypted === null) {
      console.log(`  waiting for FHE network (${i}/12)...`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  if (decrypted === null) throw new Error("userDecryptEuint never resolved");

  // total = price + observerFee + 0.25% platform fee
  const platformFee = (AMOUNT_USDC * 25n) / 10000n;
  // observer fee is whatever they registered with — we'll just print + sanity check
  const minExpected = AMOUNT_USDC + platformFee;
  console.log(`  decrypted total = ${decrypted} (${Number(decrypted) / 1e6} USDC)`);
  console.log(
    `  minimum if observerFee=0 → ${minExpected} (${Number(minExpected) / 1e6} USDC)`,
  );
  if (decrypted < minExpected)
    throw new Error(
      `decrypted total ${decrypted} < amount+platformFee ${minExpected}`,
    );

  console.log("\nSMOKE TEST PASSED — @fhevm/solidity ↔ @zama-fhe/relayer-sdk OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
