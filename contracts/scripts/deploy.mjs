#!/usr/bin/env node
/**
 * deploy.mjs - deploy CognitionCreditDistributor to Base Sepolia or Base mainnet.
 *
 * Usage:
 *   node scripts/deploy.mjs --network sepolia      [--dry-run]
 *   node scripts/deploy.mjs --network baseSepolia  [--dry-run]
 *   node scripts/deploy.mjs --network base         [--dry-run]
 *
 * Required environment variables:
 *   CREDIT_TOKEN_ADDRESS   ERC20 credit token that will be paid out
 *   ADMIN_ADDRESS          admin of the contract (use a multisig / timelock, not an EOA)
 *   DEPLOYER_PRIVATE_KEY   key used only to broadcast the deployment transaction
 *   SEPOLIA_RPC_URL / BASE_SEPOLIA_RPC_URL / BASE_RPC_URL
 *
 * Run `npm run compile` first: this script reads the compiled artifact from ./artifacts.
 *
 * STATUS: compiled and unit-tested in CI (.github/workflows/contracts-ci.yml). UNAUDITED
 * and never deployed by its author. Nothing here lifts the site's `/api/claim: 503 not_live`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS_DIR = resolve(PACKAGE_ROOT, "artifacts");

// baseSepolia was missing here while package.json already exposed `npm run deploy:base-sepolia`,
// so the runbook's testnet step failed with "--network must be one of: sepolia, base".
const NETWORKS = {
  sepolia: { chainId: 11155111, rpcEnv: "SEPOLIA_RPC_URL" },
  baseSepolia: { chainId: 84532, rpcEnv: "BASE_SEPOLIA_RPC_URL" },
  base: { chainId: 8453, rpcEnv: "BASE_RPC_URL" },
};

function usage() {
  return [
    "Usage: node scripts/deploy.mjs --network <sepolia|baseSepolia|base> [--dry-run]",
    "",
    "Env: CREDIT_TOKEN_ADDRESS, ADMIN_ADDRESS, DEPLOYER_PRIVATE_KEY, SEPOLIA_RPC_URL | BASE_SEPOLIA_RPC_URL | BASE_RPC_URL",
    "",
  ].join("\n");
}

function findArtifact(dir, fileName) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findArtifact(full, fileName);
      if (found) return found;
    } else if (entry.name === fileName) {
      return full;
    }
  }
  return null;
}

function parseArgs(argv) {
  let network = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--network" || arg === "-n") {
      network = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(usage());
      process.exit(0);
    }
    if (!arg.startsWith("-")) network = arg;
  }
  if (!network || !NETWORKS[network]) {
    process.stderr.write(`${usage()}\n[error] --network must be one of: ${Object.keys(NETWORKS).join(", ")}\n`);
    process.exit(1);
  }
  return { network, dryRun };
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    process.stderr.write(`[error] missing environment variable ${name}\n`);
    process.exit(1);
  }
  return value;
}

async function main() {
  const { network, dryRun } = parseArgs(process.argv.slice(2));
  const config = NETWORKS[network];

  const artifactPath = findArtifact(ARTIFACTS_DIR, "CognitionCreditDistributor.json");
  if (!artifactPath) {
    process.stderr.write("[error] no compiled artifact found - run `npm run compile` first\n");
    process.exit(1);
  }
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));

  const tokenAddress = requireEnv("CREDIT_TOKEN_ADDRESS");
  const adminAddress = requireEnv("ADMIN_ADDRESS");
  const privateKey = requireEnv("DEPLOYER_PRIVATE_KEY");
  const rpcUrl = requireEnv(config.rpcEnv);

  const provider = new ethers.JsonRpcProvider(rpcUrl, config.chainId);
  const wallet = new ethers.Wallet(privateKey, provider);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  if (dryRun) {
    process.stdout.write(
      [
        "[dry-run] no transaction broadcast",
        `[dry-run] network        : ${network} (chainId ${config.chainId})`,
        `[dry-run] deployer       : ${wallet.address}`,
        `[dry-run] credit token   : ${tokenAddress}`,
        `[dry-run] admin          : ${adminAddress}`,
        `[dry-run] init bytecode  : ${artifact.bytecode.length} hex chars`,
        `[dry-run] constructor args: ${tokenAddress} ${adminAddress}`,
        "",
      ].join("\n"),
    );
    return;
  }

  const contract = await factory.deploy(tokenAddress, adminAddress);
  const receipt = await contract.deploymentTransaction().wait();
  const address = await contract.getAddress();

  const deployment = {
    network,
    chainId: config.chainId,
    address,
    txHash: receipt.hash,
    creditToken: tokenAddress,
    admin: adminAddress,
    deployer: wallet.address,
    blockNumber: receipt.blockNumber,
  };

  const outDir = resolve(PACKAGE_ROOT, "deployments");
  mkdirSync(outDir, { recursive: true });
  const outFile = resolve(outDir, `${network}.json`);
  writeFileSync(outFile, `${JSON.stringify(deployment, null, 2)}\n`, "utf8");

  process.stdout.write(
    [
      `[ok] deployed CognitionCreditDistributor on ${network}`,
      `[ok] address     : ${address}`,
      `[ok] tx hash     : ${receipt.hash}`,
      `[ok] admin       : ${adminAddress}`,
      `[ok] credit token: ${tokenAddress}`,
      `[ok] record      : ${outFile}`,
      "",
      "NEXT: confirm the admin is a multisig/timelock, fund the distributor with the epoch",
      "allocation so its balance covers the declared total, then call",
      "setEpoch(epochId, root, openAt, closeAt, allocatedTotal) from that admin.",
      "",
    ].join("\n"),
  );
}

main().catch((error) => {
  process.stderr.write(`[error] ${error && error.message ? error.message : String(error)}\n`);
  process.exit(1);
});
