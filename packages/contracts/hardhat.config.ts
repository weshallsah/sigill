import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "@nomicfoundation/hardhat-ethers";
import "@fhevm/hardhat-plugin";
import * as dotenv from "dotenv";
import "./tasks";

dotenv.config();

const accounts = [
  process.env.PRIVATE_KEY,
  process.env.OBSERVER_PRIVATE_KEY,
].filter(Boolean) as string[];

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.27",
    settings: {
      evmVersion: "cancun",
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
      // Exclude the metadata hash so Etherscan verification reproduces bytecode.
      metadata: { bytecodeHash: "none" },
    },
  },
  defaultNetwork: "eth-sepolia",
  networks: {
    "arb-sepolia": {
      url:
        process.env.ARB_SEPOLIA_RPC_URL ??
        "https://sepolia-rollup.arbitrum.io/rpc",
      accounts,
      chainId: 421614,
      gasMultiplier: 1.2,
      timeout: 60000,
    },
    "eth-sepolia": {
      url:
        process.env.SEPOLIA_RPC_URL ||
        "https://ethereum-sepolia-rpc.publicnode.com",
      accounts,
      chainId: 11155111,
      gasMultiplier: 1.2,
      timeout: 60000,
    },
  },
  etherscan: {
    // Single string => Etherscan V2 multichain endpoint (the per-network object form is V1, now deprecated).
    apiKey: process.env.ETHERSCAN_API_KEY || "",
  },
};

export default config;
