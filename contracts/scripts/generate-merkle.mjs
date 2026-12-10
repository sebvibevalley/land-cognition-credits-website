#!/usr/bin/env node
/**
 * generate-merkle.mjs - freeze a cognition-credit allocation snapshot into a Merkle root.
 *
 * Usage:
 *   node scripts/generate-merkle.mjs <allocations.json> <epochId> [--out <file.json>]
 *
 * Input  : JSON array of { "address": "0x...", "amount": <int>, "tier": "SEED" }
 *           amount = whole credit units (token base units); integers only, strictly positive.
 * Output : { epochId, root, totalAmount, leafCount, leaves: [{ index, address, amount, tier, proof }] }
 *           amount / totalAmount are emitted as decimal strings so large values stay exact.
 *
 * Leaf  : keccak256(abi.encodePacked(uint256 index, address account, uint256 amount))
 * Pair  : keccak256(concat(smaller, larger)) - two 32-byte siblings hashed in sorted order
 * Tree  : level by level; a lone node on a level is promoted unchanged to the next level
 *
 * The proof emitted here is the proof that CognitionCreditDistributor.claim() accepts.
 *
 * STATUS: not compiled, not tested, not audited and not run by its author.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { getAddress, keccak256, encodePacked, concat } from "viem";

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

function usage() {
  return [
    "Usage: node scripts/generate-merkle.mjs <allocations.json> <epochId> [--out <file.json>]",
    "",
    'allocations.json : JSON array of { "address": "0x...", "amount": <int>, "tier": "SEED" }',
    "amount           : whole credit units (token base units). Integers only, > 0.",
    "                   Numbers and decimal strings are accepted; output uses strings.",
    "",
    "Prints { epochId, root, totalAmount, leafCount, leaves: [{ index, address, amount, tier, proof }] }",
    "",
  ].join("\n");
}

function fail(message) {
  process.stderr.write(`[error] ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  let out = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" || arg === "-o") {
      out = argv[i + 1];
      i += 1;
      if (out === undefined) fail("--out needs a file path");
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(usage());
      process.exit(0);
    } else if (arg.startsWith("-")) {
      fail(`unknown flag "${arg}"\n\n${usage()}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 2) {
    fail(`expected <allocations.json> and <epochId>\n\n${usage()}`);
  }

  const epochIdRaw = positional[1];
  if (!/^\d+$/.test(epochIdRaw)) fail(`epochId must be a non-negative integer, got "${epochIdRaw}"`);
  const epochId = Number(epochIdRaw);
  if (!Number.isSafeInteger(epochId)) fail("epochId is out of the safe integer range");

  return { input: positional[0], epochId, out };
}

function parseAmount(value, index) {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) fail(`entry ${index}: amount must be an integer, got ${value}`);
    if (!Number.isSafeInteger(value)) {
      fail(`entry ${index}: amount ${value} exceeds the safe integer range; pass it as a decimal string`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  fail(`entry ${index}: amount must be an integer number or a decimal string, got ${JSON.stringify(value)}`);
  return 0n;
}

function normalizeEntries(raw) {
  if (!Array.isArray(raw)) fail("allocations file must contain a JSON array of entries");
  if (raw.length === 0) fail("allocations file is empty; there is nothing to freeze");

  const seen = new Map();
  const entries = raw.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail(`entry ${index}: expected an object`);
    }

    const rawAddress = typeof entry.address === "string" ? entry.address.trim() : "";
    if (!ADDRESS_PATTERN.test(rawAddress)) {
      fail(`entry ${index}: malformed address ${JSON.stringify(entry.address)}`);
    }

    let address;
    try {
      address = getAddress(rawAddress);
    } catch {
      fail(`entry ${index}: address "${rawAddress}" failed EIP-55 checksum validation`);
    }

    const key = address.toLowerCase();
    if (seen.has(key)) {
      fail(`entry ${index}: duplicate address ${address} (first seen at entry ${seen.get(key)})`);
    }
    seen.set(key, index);

    const amount = parseAmount(entry.amount, index);
    if (amount <= 0n) fail(`entry ${index}: amount must be greater than zero`);

    const tier = entry.tier === undefined || entry.tier === null ? null : String(entry.tier);
    return { address, key, amount, tier };
  });

  // Authoritative order: ascending by lowercase address. The index is the position in this list.
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return entries;
}

function leafHash(index, address, amount) {
  return keccak256(encodePacked(["uint256", "address", "uint256"], [BigInt(index), address, BigInt(amount)]));
}

function compareBytes(a, b) {
  return Buffer.compare(Buffer.from(a.slice(2), "hex"), Buffer.from(b.slice(2), "hex"));
}

function pairHash(a, b) {
  return compareBytes(a, b) <= 0 ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

function buildLevels(hashes) {
  const levels = [hashes];
  let current = hashes;
  while (current.length > 1) {
    const next = [];
    for (let i = 0; i < current.length; i += 2) {
      next.push(i + 1 < current.length ? pairHash(current[i], current[i + 1]) : current[i]);
    }
    levels.push(next);
    current = next;
  }
  return levels;
}

function proofFor(levels, index) {
  const proof = [];
  let idx = index;
  for (let level = 0; level < levels.length - 1; level += 1) {
    const current = levels[level];
    const siblingIndex = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (siblingIndex < current.length) proof.push(current[siblingIndex]);
    idx = Math.floor(idx / 2);
  }
  return proof;
}

function rootFromProof(leaf, proof) {
  let computed = leaf;
  for (const sibling of proof) {
    computed = compareBytes(computed, sibling) <= 0
      ? keccak256(concat([computed, sibling]))
      : keccak256(concat([sibling, computed]));
  }
  return computed;
}

function main(argv) {
  const { input, epochId, out } = parseArgs(argv);

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(input, "utf8"));
  } catch (error) {
    fail(`cannot read allocations file "${input}": ${error.message}`);
  }

  const entries = normalizeEntries(parsed);

  const leaves = entries.map((entry, index) => ({
    index,
    address: entry.address,
    amount: entry.amount,
    tier: entry.tier,
    hash: leafHash(index, entry.address, entry.amount),
  }));

  const levels = buildLevels(leaves.map((leaf) => leaf.hash));
  const root = levels[levels.length - 1][0];

  const outputLeaves = leaves.map((leaf) => ({
    index: leaf.index,
    address: leaf.address,
    amount: leaf.amount.toString(),
    tier: leaf.tier,
    proof: proofFor(levels, leaf.index),
  }));

  // Self-check: every published proof must reproduce the root.
  for (const leaf of outputLeaves) {
    const recomputed = rootFromProof(leafHash(leaf.index, leaf.address, BigInt(leaf.amount)), leaf.proof);
    if (recomputed !== root) fail(`internal error: proof for index ${leaf.index} does not reproduce the root`);
  }

  const totalAmount = leaves.reduce((sum, leaf) => sum + leaf.amount, 0n);

  const output = {
    epochId,
    root,
    totalAmount: totalAmount.toString(),
    leafCount: leaves.length,
    leaves: outputLeaves,
  };

  process.stderr.write(
    "[warn] index order is authoritative: leaf index == position in the sorted-by-lowercase-address list.\n" +
      "[warn] the merkle root freezes this exact snapshot. Changing addresses, amounts, tiers or order\n" +
      "[warn] changes the root and invalidates every proof that was already handed out.\n" +
      "[warn] on-chain roots are set once per epoch by the admin (multisig or timelock). Compare the\n" +
      "[warn] printed root with rootOf(epochId) on the explorer before publishing proofs to users.\n",
  );

  const json = JSON.stringify(output, null, 2);
  if (out) {
    writeFileSync(out, `${json}\n`, "utf8");
    process.stderr.write(`[ok] wrote ${out}\n`);
  }
  process.stdout.write(`${json}\n`);
}

main(process.argv.slice(2));
