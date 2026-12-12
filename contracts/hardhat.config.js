// Hardhat configuration for the contracts/ package only.
// This file does not affect the parent Next.js application build.
require("dotenv").config();
require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

const networks = {
  hardhat: {
    chainId: 31337,
  },
};

if (process.env.SEPOLIA_RPC_URL) {
  networks.sepolia = {
    url: process.env.SEPOLIA_RPC_URL,
    chainId: 11155111,
    accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
  };
}

// Base Sepolia testnet (84532). The public endpoint is only a fallback so the network
// is always defined; a real deployment wants BASE_SEPOLIA_RPC_URL and DEPLOYER_PRIVATE_KEY.
networks.baseSepolia = {
  url: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
  chainId: 84532,
  accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
};

if (process.env.BASE_RPC_URL) {
  networks.base = {
    url: process.env.BASE_RPC_URL,
    chainId: 8453,
    accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
  };
}

module.exports = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      // Paris bytecode runs on every later EVM version, including Base.
      evmVersion: "paris",
    },
  },
  networks,
  paths: {
    // Solidity sources only. Pointing this at the package root made hardhat treat
    // node_modules as local sources and abort with HH1006.
    sources: "./src",
    tests: "./test",
    artifacts: "./artifacts",
    cache: "./cache",
  },
};
