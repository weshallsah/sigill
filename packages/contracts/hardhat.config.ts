import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "@nomicfoundation/hardhat-ethers";
import "cofhe-hardhat-plugin";
import * as dotenv from "dotenv";
import "./tasks";

dotenv.config();

const accounts = [
  process.env.PRIVATE_KEY,
  process.env.OBSERVER_PRIVATE_KEY,
].filter(Boolean) as string[];

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.25",
    settings: {
      evmVersion: "cancun",
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
    },
  },
  defaultNetwork: "zama-devnet",
  networks: {
    hardhat: {
      hardfork: "cancun",
    },
    "zama-devnet": {
      url: process.env.ZAMA_RPC_URL ?? "https://devnet.zama.ai",
      accounts,
      chainId: 8009,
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
    apiKey: process.env.ETHERSCAN_API_KEY || "",
  },
};

export default config;
