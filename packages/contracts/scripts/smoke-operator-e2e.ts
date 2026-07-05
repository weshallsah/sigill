
import hre from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { getDeployment } from "../tasks/utils";

const PRODUCT_ID = 1n;
const AMOUNT_USDC = 10_000_000n; // 10 USDC
const WRAP_AMOUNT = 15_000_000n; // 15 USDC
const PLATFORM_FEE = (AMOUNT_USDC * 25n) / 10000n;

const USDC_ABI = [
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
];
const WRAPPER_ABI = [
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
  "function underlying() view returns (address)",
];

function toBytes32(handle: bigint): string {
  return "0x" + handle.toString(16).padStart(64, "0");
}

async function main() {
  const { ethers, fhevm, network } = hre;
  const sigillAddr = getDeployment(network.name, "Sigill");
  const wrapperAddr = getDeployment(network.name, "ConfidentialERC20");
  if (!sigillAddr || !wrapperAddr) throw new Error(`missing deployments for ${network.name}`);

  await fhevm.initializeCLIApi();

  const [buyer] = await ethers.getSigners();
  console.log(`buyer   : ${buyer.address}`);
  console.log(`sigill  : ${sigillAddr}`);
  console.log(`wrapper : ${wrapperAddr} (official cUSDCMock)\n`);

  const wrapper = new ethers.Contract(wrapperAddr, WRAPPER_ABI, buyer);
  const usdcAddr: string = await wrapper.underlying();
  const usdc = new ethers.Contract(usdcAddr, USDC_ABI, buyer);
  const sigill = await ethers.getContractAt("Sigill", sigillAddr, buyer);

  // ── 1. faucet + wrap ──
  const bal: bigint = await usdc.balanceOf(buyer.address);
  console.log(`① USDCMock balance: ${Number(bal) / 1e6}`);
  if (bal < WRAP_AMOUNT) {
    console.log("   minting 100 from the official faucet…");
    await (await usdc.mint(buyer.address, 100_000_000n)).wait();
  }
  const allowance: bigint = await usdc.allowance(buyer.address, wrapperAddr);
  if (allowance < WRAP_AMOUNT) {
    console.log("   approving wrapper…");
    await (await usdc.approve(wrapperAddr, (1n << 256n) - 1n)).wait();
  }
  console.log(`   wrapping ${Number(WRAP_AMOUNT) / 1e6} USDC…`);
  await (await wrapper.wrap(buyer.address, WRAP_AMOUNT)).wait();
  console.log("   wrapped ✓");

  // ── 2. operator grant ──
  if (!(await wrapper.isOperator(buyer.address, sigillAddr))) {
    console.log("② granting Sigill operator status…");
    const until = BigInt(Math.floor(Date.now() / 1000)) + 180n * 86_400n;
    await (await wrapper.setOperator(sigillAddr, until)).wait();
  } else {
    console.log("② Sigill already operator ✓");
  }

  // ── 3. quote ──
  console.log("③ encrypting productId + amount, sending quoteOrder…");
  const enc = await fhevm
    .createEncryptedInput(sigillAddr, buyer.address)
    .add64(PRODUCT_ID)
    .add64(AMOUNT_USDC)
    .encrypt();
  const quoteTx = await (sigill as any).quoteOrder(
    enc.handles[0],
    buyer.address, // this wallet is the registered observer too
    enc.handles[1],
    enc.inputProof,
    { gasLimit: 1_500_000n },
  );
  const quoteRc = await quoteTx.wait();
  const quoted = quoteRc!.logs
    .map((l: any) => {
      try {
        return (sigill as any).interface.parseLog({ topics: l.topics, data: l.data });
      } catch {
        return null;
      }
    })
    .find((p: any) => p?.name === "OrderQuoted");
  if (!quoted) throw new Error("OrderQuoted missing");
  const pendingId = quoted.args.pendingId as bigint;
  console.log(`   pendingId=${pendingId} ✓`);

  console.log("④ confirmOrder…");
  const confTx = await (sigill as any).confirmOrder(pendingId, { gasLimit: 1_800_000n });
  const confRc = await confTx.wait();
  const placed = confRc!.logs
    .map((l: any) => {
      try {
        return (sigill as any).interface.parseLog({ topics: l.topics, data: l.data });
      } catch {
        return null;
      }
    })
    .find((p: any) => p?.name === "OrderInProccessed" || p?.name === "OrderInQueued");
  if (!placed) throw new Error("no order event in confirm receipt");
  const orderId = placed.args.orderId as bigint;
  console.log(`   ${placed.name} orderId=${orderId} ✓`);

  // ── 5. verify escrow ──
  console.log("⑤ user-decrypting encPaid…");
  const order = await (sigill as any).getOrder(orderId);
  const paid = await fhevm.userDecryptEuint(
    FhevmType.euint64,
    toBytes32(BigInt(order.encPaid)),
    sigillAddr,
    buyer,
  );
  const expected = AMOUNT_USDC + PLATFORM_FEE; // observer fee is 0
  console.log(`   encPaid = ${Number(paid) / 1e6} USDC (expected ${Number(expected) / 1e6})`);
  if (paid !== expected) throw new Error(`escrow mismatch: ${paid} != ${expected}`);
  console.log("\n✓ operator-model escrow verified end-to-end on the official wrapper");
}

main().catch((err) => {
  console.error("smoke failed:", err);
  process.exit(1);
});
