# `contracts/` — CognitionCreditDistributor (unaudited reference implementation)

## 0. Read this first — status

- **Compiled and unit-tested in CI, still UNAUDITED and never deployed.** `.github/workflows/contracts-ci.yml` installs, compiles (`solc 0.8.20`, `evmVersion: paris`) and runs the suite on every push to this branch, and the suite is green. Nothing here has been independently audited, and no address, epoch or allocation snapshot has been published.
- **It is not wired to any live site surface.** The site's `/api/claim` **must keep returning `503 not_live`** until an audited deployment of this contract exists and its address + ABI are deliberately configured. Flipping that endpoint is a separate, reviewed change, not part of this package.
- This is an **alternative reference implementation** written for this repo. It is *not* a copy of, and is not derived from, any existing `RewardDistributorV2` artifact.
- It is a **single, non-upgradeable contract with zero imports** (no OpenZeppelin), so it can compile standalone in a fresh `hardhat init` or be pasted into Remix with no dependency setup.
- `KNOWN_ISSUES.md` is the current list of what is closed and what is still unverified. Read it alongside this file.

## 1. Contents

| Path | Purpose |
| --- | --- |
| `src/CognitionCreditDistributor.sol` | The distributor contract. `pragma solidity 0.8.20`, no imports. |
| `src/MockERC20.sol` | Test-only mocks: standard, no-return and lying ERC20s. |
| `scripts/generate-merkle.mjs` | Off-chain Merkle generator (Node ESM, uses `viem` from the parent repo). |
| `scripts/deploy.mjs` | Deploy helper for Sepolia / Base Sepolia / Base mainnet. |
| `test/` | Hardhat unit tests, including the scaffold guards added after the static audit. |
| `hardhat.config.js` | Compiler + network config for this folder only (`paths.sources = ./src`). |
| `package.json` | **Private** Hardhat package. Its dev dependencies do not affect the parent Next.js build. |
| `.github/workflows/contracts-ci.yml` | The build proof: install, compile, test, with `::error::` annotations so failures are readable without admin log access. |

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
- `setEpoch(epochId, root, openAt, closeAt, allocatedTotal)` freezes a root, a window (`openAt`/`closeAt` as unix seconds, `uint64`) and the **declared allocation** — the sum of every leaf amount in that epoch, in token base units. It reverts on a zero root, `closeAt <= openAt`, a window that already closed, a window longer than `MAX_CLAIM_WINDOW` (3650 days), a zero allocation, and an allocation larger than the credits the contract already holds.
- **An epoch is configurable once.** After that the root and the declared allocation are immutable, the window can only be shortened by `closeEpoch`, and a window that has ended — by time or by `closeEpoch` — can never be reopened, not even with the same root, not even in the same block. Reverting on an epoch that already has `totalClaimed > 0` keeps its own message (`root frozen after claims`).
- `claim(epochId, index, amount, proof)` reverts when paused, when the epoch has no root, before `openAt`, after `closeAt`, when the address already claimed in that epoch, when `amount == 0`, when the payout would push `totalClaimed` past `totalAllocated`, and when the proof does not reproduce the root. It sets `isClaimed`, `claimedAmount` and `epoch.totalClaimed` **before** the token transfer, then transfers and emits `Claimed(epochId, account, amount, index)`.
- `verify(epochId, index, account, amount, proof)` is a **view** helper the website can call to pre-check a claim without sending a transaction, including the allocation bound. `epochInfo(epochId)` returns `(merkleRoot, claimOpenAt, claimCloseAt, totalClaimed, totalAllocated)`; `rootOf(epochId)` returns the root; `maxClaimCloseAt` returns the latest close time ever configured.
- `closeEpoch(epochId)` ends a window early and can only **shorten** it. It does not lower `maxClaimCloseAt`.
- `recoverUnclaimed(to, amount)` moves never-claimed credits out. It is admin-only, requires `paused == true`, and requires `block.timestamp > maxClaimCloseAt` — the latest close time **ever** configured, not merely the last epoch's — so it cannot drain a live window, including an older epoch that is still open when a newer short epoch has already closed. Consequence: recovery needs no `closeEpoch` calls, but it does wait for the nominal end of the longest window ever declared.

## 4. Admin model and threat notes

- **The root setter is fully trusted at epoch open.** Whoever holds `admin` decides who is entitled to how many credits for that epoch. That is a design property, not a bug. Hold `admin` in a **multisig** (e.g. 3-of-5) or a **timelock with a public delay**. Every admin function carries NatSpec saying so.
- `admin` rotation is two-step (`transferAdmin` → `acceptAdmin`), so a wrong nomination cannot take control instantly.
- `pause()` stops all payouts; `recoverUnclaimed` only works while paused, so a pause plus an expired window is the recovery procedure.
- **The contract never mints.** It pays out what it holds, so the treasury must transfer the epoch allocation into the distributor *before* calling `setEpoch`. The `setEpoch` check that `allocatedTotal <= balanceOf(distributor)` is the cheap half of solvency; `claim` enforces the other half against `totalClaimed`.
- **Only standard ERC20s are supported.** The payout path asserts the recipient's balance increased by exactly `amount`, so fee-on-transfer, rebasing and other lossy tokens are rejected by design. A token that returns no data is tolerated; a token that returns `true` without moving balances is rejected. The constructor refuses a credit-token address with no code, so a typo fails at deploy instead of at the first payout.
- **No self-destruct, no delegatecall, no proxy, no upgrade path.** Fixing a bug means deploying a new contract and migrating users; there is no in-place upgrade.
- The site must not trust its own server for amounts: read amounts from the published Merkle JSON and validate with `verify()`.

## 5. Build and deploy runbook (human, in order)

1. `cd contracts && npm install` — installs only this folder's dev dependencies. The Merkle script resolves `viem` from the parent repo's install; if `contracts/` is ever installed standalone, add `viem` to this package too.
2. `npm run compile` — `solc 0.8.20`, `evmVersion: paris`. Green in CI today.
3. `npm test` — the unit suite on the local Hardhat network. Green in CI today; keep it green before any deployment.
4. Build the allocation snapshot: read Polygon LAND balances for `0x9d305a42A3975Ee4c1C57555BeD5919889DCE63F` (the source the site already reads), assign the SEED/CREATOR/ESTATE/WHALE tiers and their 1.0/1.3/1.7/2.0 multipliers, decay per epoch, and write integer amounts into `allocations.json`. Archive the snapshot file and its timestamp.
5. `node scripts/generate-merkle.mjs allocations.json 1 --out epoch-1.json` — prints the root and the total. **The index order is authoritative and the root freezes the snapshot.** Record the root, the leaf count and the total; the total is the `allocatedTotal` you pass to `setEpoch`.
6. Deploy to Base Sepolia: `npm run deploy:base-sepolia` with `CREDIT_TOKEN_ADDRESS`, `ADMIN_ADDRESS`, `DEPLOYER_PRIVATE_KEY`, `BASE_SEPOLIA_RPC_URL` set (`--dry-run` first). **Confirm `admin` is the multisig/timelock, not the deployer EOA.**
7. Fund the distributor: transfer the epoch allocation to the distributor address and confirm `creditToken.balanceOf(distributor) >= allocatedTotal`.
8. `setEpoch(1, root, openAt, closeAt, allocatedTotal)` — from the multisig/timelock, on the right chain. Confirm the emitted `MerkleRootUpdated` (it now carries the allocation), that `rootOf(1)` matches the published root byte for byte, and that `epochInfo(1).totalAllocated` matches the published total.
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
| Epoch solvency | "this epoch is covered" | `epochInfo(epochId).totalAllocated` vs `totalClaimed`, and `creditToken.balanceOf(distributor)`. |
| Submit claim | "claiming now" | `claim(epochId, index, amount, proof)`, sent from the wallet via wagmi/viem. |
| Confirmation | "credits delivered" | `Claimed(epochId, account, amount, index)` event, plus the recipient's token balance. |
| Progress | "N of M claimed" | `epochInfo(epochId).totalClaimed` against `epochInfo(epochId).totalAllocated`. |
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

Item 8 of the old list — "confirmation that the contract compiles under solc 0.8.20 with `evmVersion = paris`" — is done: CI compiles and tests it on every push.
