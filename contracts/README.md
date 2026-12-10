# `contracts/` — CognitionCreditDistributor (unaudited reference implementation)

## 0. Read this first — status

- **This package is an UNAUDITED reference implementation.** It has **not been compiled, unit-tested, audited or deployed** by its author. Treat every byte of it as unverified.
- **It is not wired to any live site surface.** The site's `/api/claim` **must keep returning `503 not_live`** until an audited deployment of this contract exists and its address + ABI are deliberately configured. Flipping that endpoint is a separate, reviewed change, not part of this package.
- This is an **alternative reference implementation** written for this repo. It is *not* a copy of, and is not derived from, any existing `RewardDistributorV2` artifact.
- **No token, no epoch and no allocation snapshot referenced here has been published.** No address, amount or script in this folder has been run against a live chain.
- It is a **single, non-upgradeable contract with zero imports** (no OpenZeppelin), so it can compile standalone in a fresh `hardhat init` or be pasted into Remix with no dependency setup.

## 1. Contents

| Path | Purpose |
| --- | --- |
| `CognitionCreditDistributor.sol` | The distributor contract. `pragma solidity 0.8.20`, no imports. |
| `scripts/generate-merkle.mjs` | Off-chain Merkle generator (Node ESM, uses `viem` from the parent repo). |
| `scripts/deploy.mjs` | Deploy helper for Base Sepolia / Base mainnet. |
| `test/` | Hardhat unit tests plus test-only ERC20 mocks (standard / no-return / lying). |
| `hardhat.config.js` | Compiler + network config for this folder only. |
| `package.json` | **Private** Hardhat package. Its dev dependencies do not affect the parent Next.js build. |

The parent app (`root package.json`, `src/`, `next.config`, `tsconfig`, `netlify.toml`) is **untouched**. `contracts/` is a self-contained package: install and build it separately, and keep `contracts/node_modules` out of the site publish directory.

## 2. Leaf, proof and root spec

| Item | Definition |
| --- | --- |
| Leaf | `keccak256(abi.encodePacked(uint256 index, address account, uint256 amount))` — 32 + 20 + 32 bytes, **no type tags**. |
| Sibling pair | `keccak256(abi.encodePacked(smaller, larger))` where "smaller" compares the two 32-byte values as unsigned integers (byte order). |
| Tree | Level by level; a lone node on a level is **promoted unchanged** to the next level (not duplicated). |
| Proof | Sibling hashes bottom-up; `MAX_PROOF_DEPTH = 32` bounds the verification loop. |
| Amounts | Integer token base units. If the credit token has 18 decimals, one credit unit = `1e18` base units. |
| Index | The leaf's **position in the list sorted by lowercase address, ascending**. The index is part of the leaf, so it is part of the entitlement. |

`scripts/generate-merkle.mjs` is the canonical producer: it sorts, assigns indexes, builds the tree, self-checks every proof against the root, and rejects duplicate addresses, malformed addresses, non-integer amounts and zero/negative amounts.

## 3. Epoch model

- `epochId` is a `uint256` chosen by the admin; `lastEpochId` tracks the highest configured epoch.
- `setEpoch(epochId, root, openAt, closeAt)` freezes a root and a window (`openAt`/`closeAt` are unix seconds, `uint64`). It reverts on a zero root, `closeAt <= openAt`, a window that already closed, a window longer than `MAX_CLAIM_WINDOW` (3650 days), and on changing the root of an epoch that already has `totalClaimed > 0`.
- `claim(epochId, index, amount, proof)` reverts when paused, when the epoch has no root, before `openAt`, after `closeAt`, when the address already claimed in that epoch, when `amount == 0`, and when the proof does not reproduce the root. It sets `isClaimed`, `claimedAmount` and `epoch.totalClaimed` **before** the token transfer, then transfers and emits `Claimed(epochId, account, amount, index)`.
- `verify(epochId, index, account, amount, proof)` is a **view** helper the website can call to pre-check a claim without sending a transaction. `epochInfo(epochId)` returns `(merkleRoot, claimOpenAt, claimCloseAt, totalClaimed)`; `rootOf(epochId)` returns the root.
- `closeEpoch(epochId)` ends a window early and can only **shorten** it.
- `recoverUnclaimed(to, amount)` moves never-claimed credits out. It is admin-only, requires `paused == true`, and requires `block.timestamp` to be past the last configured epoch's close time — so it cannot drain a live window.

## 4. Admin model and threat notes

- **The root setter is fully trusted at epoch open.** Whoever holds `admin` decides who is entitled to how many credits for that epoch. Hold `admin` in a **multisig** (e.g. 3-of-5) or a **timelock with a public delay**. Every admin function carries NatSpec saying so.
- `admin` rotation is two-step (`transferAdmin` → `acceptAdmin`), so a wrong nomination cannot take control instantly.
- `pause()` stops all payouts; `recoverUnclaimed` only works while paused, so a pause plus a closed window is the safe recovery procedure.
- **The contract never mints.** It pays out what it holds, so the treasury must transfer the epoch allocation into the distributor *before* the window opens. There is no pull-based funding path in this version.
- **Only standard ERC20s are supported.** The payout path asserts the recipient's balance increased by exactly `amount`, so fee-on-transfer, rebasing and other lossy tokens are rejected by design. A token that returns no data is tolerated; a token that returns `true` without moving balances is rejected.
- **No self-destruct, no delegatecall, no proxy, no upgrade path.** Fixing a bug means deploying a new contract and migrating users; there is no in-place upgrade.
- Insolvency risk exists while the contract holds credits: if the treasury under-funds an epoch, claims revert on transfer. Monitor `epochInfo(epochId).totalClaimed` against the published `totalAmount`.
- The site must not trust its own server for amounts: read amounts from the published Merkle JSON and validate with `verify()`.

## 5. Deploy runbook (human, in order)

1. `cd contracts && npm install` — installs only this folder's dev dependencies. The parent app's `node_modules` and `package.json` are untouched. The Merkle script resolves `viem` from the parent repo's install; if `contracts/` is ever installed standalone, add `viem` to this package too.
2. `npm run compile` — downloads solc 0.8.20 (needs network access). Confirm it compiles before anything else.
3. `npm test` — run the unit tests on the local Hardhat network. They must pass before any deployment.
4. Build the allocation snapshot: read Polygon LAND balances for the credit token `0x9d305a42A3975Ee4c1C57555BeD5919889DCE63F` (the source the site already reads), assign the SEED/CREATOR/ESTATE/WHALE tiers and their 1.0/1.3/1.7/2.0 multipliers, decay per epoch, and write integer amounts into `allocations.json`. Archive the snapshot file and its timestamp.
5. `node scripts/generate-merkle.mjs allocations.json 1 --out epoch-1.json` — prints the root. **The index order is authoritative and the root freezes the snapshot.** Record the root, the leaf count and the total.
6. Deploy to Base Sepolia: `npm run deploy:sepolia` with `CREDIT_TOKEN_ADDRESS`, `ADMIN_ADDRESS`, `DEPLOYER_PRIVATE_KEY`, `SEPOLIA_RPC_URL` set. **Confirm `admin` is the multisig/timelock, not the deployer EOA.**
7. Fund the distributor: transfer the epoch allocation to the distributor address and confirm `creditToken.balanceOf(distributor) >= totalAmount`.
8. `setEpoch(1, root, openAt, closeAt)` — from the multisig/timelock, on the right chain. Confirm the emitted `MerkleRootUpdated` and that `rootOf(1)` matches the published root byte for byte.
9. Single test claim: one real account claims. Confirm the `Claimed` event, `isClaimed(epochId, address)`, `claimedAmount`, `epochInfo(epochId).totalClaimed`, and the recipient's token balance.
10. Verify on Basescan: contract source, `admin`/`pendingAdmin`, the credit token address, and the epoch root.
11. Only after 1–10 are green: wire the contract address + ABI into the site's claim path. **Until then `/api/claim` stays `503 not_live`.**

## 6. Dependency table — site claim → contract function

| Site surface | Claim the site would make | Function that would make it true |
| --- | --- | --- |
| `/api/eligibility/[address]` | "this LAND holder is eligible" | Off-chain (Polygon LAND `balanceOf`) as today. On-chain corroboration: `rootOf(epochId)` / `epochInfo(epochId).merkleRoot` proves a snapshot exists. |
| Eligibility → amount | "you have X credits" | `verify(epochId, index, account, amount, proof)` plus the published `leaves[].amount` (amount comes from the Merkle JSON, never from the request). |
| Claim status | "already claimed" | `isClaimed(epochId, address)` and `claimedAmount(epochId, address)`. |
| Claim window | "the window is open" | `epochInfo(epochId)` → `claimOpenAt`, `claimCloseAt` compared with the current block timestamp. |
| Epoch root | "the allocation root is X" | `rootOf(epochId)` / `epochInfo(epochId).merkleRoot`. |
| Submit claim | "claiming now" | `claim(epochId, index, amount, proof)`, sent from the wallet via wagmi/viem. |
| Confirmation | "credits delivered" | `Claimed(epochId, account, amount, index)` event, plus the recipient's token balance. |
| Progress | "N of M claimed" | `epochInfo(epochId).totalClaimed` against the published `totalAmount`. |
| Service status | "claims are live" | `paused()` plus the existence of an epoch whose window is open. |
| `/api/claim` | server-side claim | Not implemented here. It needs the deployed address + ABI and a reviewed change; it must stay `503 not_live` until then. |

## 7. What is still needed from a human

1. **Gas budget** on Base for deploy, `setEpoch` and `claim` — measured, funded and confirmed on Base Sepolia.
2. **Funding decision**: who transfers the credit allocation into the distributor, and what happens on a shortfall mid-epoch.
3. **Audit review** — specifically the leaf/proof encoding (index + account + amount, no type tags) and the sorted-pair rule; a mismatch between the generator and the contract is the highest-impact bug class here.
4. **Snapshot provenance**: how the Polygon LAND snapshot is produced, timestamped, archived and reproducible.
5. **Go/no-go** on flipping `/api/claim` away from `503 not_live`, and on which address/ABI config the site reads.
6. **Token confirmation**: that the Base credit token is a standard ERC20 (18 decimals, no fee-on-transfer, no rebasing) and that `balanceOf` is accurate.
7. **A second pair of eyes** on the multisig/timelock holders of `admin`, and on the `recoverUnclaimed` path.
8. **Confirmation that the contract compiles** under solc 0.8.20 with `evmVersion = paris` — this has not been done by the author.
