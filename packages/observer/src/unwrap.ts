import { ethers } from "ethers";

import { config } from "./config";
import { CUsdcAbi } from "./abi";
import { getInstance, encrypt64, userDecryptHandle, publicDecryptHandle } from "./fhe";

async function main() {
  const argv = process.argv.slice(2);
  const isFinalize = argv[0] === "finalize" || argv[0] === "claim";

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const cUSDC = new ethers.Contract(config.cUSDCAddress, CUsdcAbi, wallet);
  const usdcAddress = process.env.USDC_ADDRESS as `0x${string}` | undefined;
  const usdc = usdcAddress
    ? new ethers.Contract(
        usdcAddress,
        ["function balanceOf(address) view returns (uint256)"],
        wallet,
      )
    : null;

  console.log("╔══════════════════════════════════════════════╗");
  console.log("║   Sigill — observer unwrap cUSDC → USDC       ║");
  console.log("╚══════════════════════════════════════════════╝");
  console.log(`  signer : ${wallet.address}`);
  console.log(`  cUSDC  : ${config.cUSDCAddress} (official ERC-7984 wrapper)`);

  await getInstance();

  if (isFinalize) {
    const requestId = argv[1];
    if (!requestId?.startsWith("0x")) {
      throw new Error("Usage: pnpm unwrap finalize <unwrapRequestId (bytes32)>");
    }
    const usdcBefore = usdc ? await usdc.balanceOf(wallet.address) : 0n;
    await finalize(cUSDC, requestId);
    if (usdc) {
      const after = await usdc.balanceOf(wallet.address);
      console.log(`  USDC delta  : +${Number(after - usdcBefore) / 1e6} USDC`);
    }
    return;
  }

  // ── figure out amount ──
  const rawAmount = argv[0];
  let amountRaw: bigint;
  if (!rawAmount) {
    console.log("\n① Decrypting sealed balance to compute unwrap amount…");
    const handleHex: string = await (cUSDC as any).confidentialBalanceOf(wallet.address);
    const handle = BigInt(handleHex);
    if (handle === 0n) {
      console.log("  nothing to unwrap — sealed balance is empty");
      return;
    }
    amountRaw = await decryptWithRetry(wallet, handle);
    if (amountRaw === 0n) {
      console.log("  nothing to unwrap — sealed balance is 0");
      return;
    }
    console.log(`  sealed balance : ${Number(amountRaw) / 1e6} USDC\n`);
  } else {
    const human = Number(rawAmount);
    if (!Number.isFinite(human) || human <= 0) throw new Error(`Invalid amount: ${rawAmount}`);
    amountRaw = BigInt(Math.floor(human * 1_000_000));
    console.log(`  amount : ${human} USDC (${amountRaw} raw)\n`);
  }

  const usdcBefore = usdc ? await usdc.balanceOf(wallet.address) : 0n;
  if (usdc) console.log(`  USDC before : ${Number(usdcBefore) / 1e6}\n`);

  console.log("② Encrypting unwrap amount…");
  const { handle: encAmount, inputProof } = await encrypt64(
    config.cUSDCAddress,
    wallet.address,
    amountRaw,
  );

  console.log("③ Calling unwrap (burn + open request)…");
  const reqTx = await (cUSDC as any)["unwrap(address,address,bytes32,bytes)"](
    wallet.address,
    wallet.address,
    encAmount,
    inputProof,
  );
  const reqReceipt: ethers.TransactionReceipt = await reqTx.wait();
  console.log(`  tx: ${reqTx.hash}`);
  console.log(`  ${config.explorer}/tx/${reqTx.hash}`);

  const iface = cUSDC.interface;
  const log = reqReceipt.logs.find((l) => {
    try {
      return iface.parseLog({ topics: l.topics as string[], data: l.data })?.name === "UnwrapRequested";
    } catch {
      return false;
    }
  });
  if (!log) throw new Error("UnwrapRequested event missing from receipt");
  const parsed = iface.parseLog({ topics: log.topics as string[], data: log.data })!;
  const unwrapRequestId = parsed.args.unwrapRequestId as string;
  console.log(`  unwrapRequestId: ${unwrapRequestId}`);

  // ── steps 2+3: public decrypt + finalize ──
  await finalize(cUSDC, unwrapRequestId);

  if (usdc) {
    const after = await usdc.balanceOf(wallet.address);
    console.log(`\n  USDC after  : ${Number(after) / 1e6}`);
    console.log(`  USDC delta  : +${Number(after - usdcBefore) / 1e6} USDC`);
  }
}

async function finalize(cUSDC: ethers.Contract, unwrapRequestId: string) {
  console.log("④ Waiting for public decryption…");
  let plain: bigint | null = null;
  let proof: string | null = null;
  for (let i = 1; i <= 12; i++) {
    try {
      const res = await publicDecryptHandle(unwrapRequestId);
      plain = res.value;
      proof = res.decryptionProof;
      break;
    } catch {
    }
    if (i < 12) await new Promise((r) => setTimeout(r, 3_000));
  }
  if (plain === null || proof === null) {
    throw new Error(
      `public decryption still pending — retry later with: pnpm unwrap finalize ${unwrapRequestId}`,
    );
  }
  console.log(`  cleartext: ${Number(plain) / 1e6} USDC`);

  console.log("⑤ Calling finalizeUnwrap…");
  const finTx = await (cUSDC as any).finalizeUnwrap(unwrapRequestId, plain, proof, {
    gasLimit: 500_000n,
  });
  const rc = await finTx.wait();
  console.log(`  tx: ${finTx.hash} · gasUsed=${rc?.gasUsed}`);
}

async function decryptWithRetry(wallet: ethers.Wallet, handle: bigint): Promise<bigint> {
  for (let i = 1; i <= 10; i++) {
    try {
      return await userDecryptHandle(wallet, handle, config.cUSDCAddress);
    } catch {
      if (i < 10) await new Promise((r) => setTimeout(r, 3_000));
    }
  }
  throw new Error("could not decrypt sealed balance — relayer still processing");
}

main().catch((err) => {
  console.error("[unwrap] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
