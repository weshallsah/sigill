import crypto from "node:crypto";
import { ethers } from "ethers";
import { config } from "./config";
import { SigillAbi } from "./abi";
import { userDecryptHandle } from "./fhe";

// Buyer-side check: decrypt AES key, fetch IPFS, open envelope
async function main() {
  const orderId = BigInt(process.argv[2] ?? "3");
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const sigill = new ethers.Contract(config.sigillAddress, SigillAbi, wallet);

  const order = await sigill.getOrder(orderId);
  const aesKeyBig = await userDecryptHandle(wallet, BigInt(order.encAesKey), config.sigillAddress);
  const key = Buffer.from(aesKeyBig.toString(16).padStart(32, "0"), "hex");

  const gw = process.env.PINATA_GATEWAY ?? "gateway.pinata.cloud";
  const cid = (order.ipfsCid as string).replace(/^ipfs:\/\//, "");
  const res = await fetch(`https://${gw}/ipfs/${cid}`);
  const payload = (await res.json()) as { iv: string; ciphertext: string; tag: string };

  const decipher = crypto.createDecipheriv("aes-128-gcm", key, Buffer.from(payload.iv, "hex"));
  decipher.setAuthTag(Buffer.from(payload.tag, "hex"));
  const plain = Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, "hex")), decipher.final()]);
  console.log(`order #${orderId} code: "${plain.toString("utf8")}"`);
}

main().catch((e) => { console.error(e); process.exit(1); });
