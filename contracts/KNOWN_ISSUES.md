# Known issues — read with `README.md`

Last rewritten 2026-12-12. The earlier version of this file said nothing in `contracts/` had been
compiled or tested. That is no longer true: `.github/workflows/contracts-ci.yml` installs, compiles and
runs the suite on every push to this branch, and the suite is green. What is still true is that nothing
here has been independently audited and nothing has been deployed to any chain.

## Closed, and covered by tests

1. **`closeEpoch` was reopenable.** `setEpoch` accepted the same root again with a later window, so a
   closed epoch could be reopened. An epoch is now configurable once: the root and the declared
   allocation are immutable, the window can only be shortened by `closeEpoch`, and a window that has
   ended — by time or by `closeEpoch` — cannot be reconfigured. The comparison is strict (`<`), because
   `closeEpoch` writes `claimCloseAt = block.timestamp`, so a same-block close then re-set would
   otherwise slip through.
2. **`recoverUnclaimed` could drain a still-open earlier epoch.** It only checked the highest epoch id,
   so a short later epoch could be closed and used to empty credits owed to a longer, still-open epoch.
   Recovery now requires `block.timestamp > maxClaimCloseAt`, the latest close time ever configured,
   which is monotonic and never lowered by an early close. Consequence: recovery needs no `closeEpoch`
   calls, and it waits for the nominal end of the longest window ever declared, not for an admin action.
3. **No allocation accounting.** `Epoch` now carries `totalAllocated`, set once at `setEpoch`, capped
   by the contract's own token balance, surfaced by `epochInfo` and the `MerkleRootUpdated` event, and
   enforced on every `claim` (`totalClaimed + amount <= totalAllocated`). `verify()` mirrors it.
4. **The constructor accepted any address as the credit token.** It now requires code at that address.
5. **`scripts/deploy.mjs` had no Base Sepolia.** `package.json` exposed `deploy:base-sepolia` and
   `hardhat.config.js` defined chain 84532, but the script's own network map did not, so the runbook
   step exited with a usage error. Fixed.

## Not verified — the honest gaps

- **No independent audit.** The merkle logic was reviewed and property-tested off-chain (200,929
  adversarial cases, artifact A76B483E) and the on-chain/off-chain implementations now run against each
  other in `claim` and `verify`. That is not the same as a Solidity audit.
- **Gas is unmeasured.** No `claim()`, `setEpoch` or `recoverUnclaimed` cost has been measured on Base.
- **Solvency depends on the treasury.** The contract never mints. `setEpoch` refuses to declare more than
  the contract currently holds, but credits spent or moved after that are not tracked.
- **`MAX_CLAIM_WINDOW` and `MAX_PROOF_DEPTH` are bounds, not measured limits.**
- **Only plain ERC20s are supported.** The payout path asserts the recipient's balance grew by exactly
  `amount`, so fee-on-transfer and rebasing tokens are rejected by design. Whether the real credit token
  is plain is a question for whoever deploys it.
- **No deployment exists.** No address, no epoch, no allocation snapshot has been published.
- **Admin trust is total at epoch open.** Whoever holds `admin` decides the root. That is a design
  property, not a bug, and it is why the docs insist on a multisig or timelock.

## Unchanged and intentional

- `/api/claim` on the site still returns `503 not_live`. Nothing in this branch lifts that, and nothing
  in it has been run against a chain.
- No file outside `contracts/` is touched by this branch.
