# Known issues — read with `README.md`

This file lists defects I can see in the package but could not fix or verify, because I have no Solidity
toolchain and no network access to run anything. Nothing in `contracts/` has been compiled, tested,
audited or deployed.

## Blocking before `npm test`

1. **Two hex literals in the test file are JS numbers, not bytes strings.**
   `test/CognitionCreditDistributor.test.js` passes `0x1234` (in the "freezes the root once the epoch has
   claims" case) and `0xdeadbeef` (in the "rejects an invalid proof" case) to `ethers.keccak256()`. As
   written those are numeric literals (4660 and 3735928559), which `keccak256` will not accept. Quote them
   as `"0x1234"` and `"0xdeadbeef"` before running the suite. Expect exactly those two cases to fail
   otherwise.

2. **`scripts/deploy.mjs` imports `ethers`, which this package does not install.**
   `contracts/package.json` lists only `hardhat`, `@nomicfoundation/hardhat-toolbox` and `dotenv`. The
   parent repo's dependencies are `viem` and `wagmi` — there is **no** `ethers` anywhere in the tree, so the
   import resolves to nothing. Either `npm i --save-dev ethers` inside `contracts/`, or port the script to
   `viem`. `scripts/generate-merkle.mjs` is fine: it imports `viem` and Node resolves it from the parent
   install because `contracts/` sits inside the repo.

3. **`hardhat.config.js` sets `paths.sources` to the package root.**
   This lets `CognitionCreditDistributor.sol` live at the top of `contracts/` instead of `contracts/contracts/`,
   but it also means everything else at the root is treated as a source directory. If compile picks up
   unexpected files, move the contract into `contracts/src/` and point `paths.sources` there.

## Unverified, not known-broken

- The leaf encoding (`keccak256(abi.encodePacked(index, account, amount))`) and the sorted-pair proof rule
  are implemented twice, once in Solidity and once in JS. They have never been run against each other. A
  mismatch between them is the highest-impact bug class in this package and is exactly what the unit tests
  exist to catch.
- The `_safeTransfer` balance-delta assertion assumes a plain ERC20. Fee-on-transfer and rebasing tokens
  are rejected by design, which is only correct if the real credit token is plain.
- `MAX_CLAIM_WINDOW` and `MAX_PROOF_DEPTH` are safety bounds, not tested limits.
- Gas cost per `claim()` is unmeasured.

## Unchanged and intentional

- `/api/claim` on the site still returns `503 not_live`. Nothing here lifts that. The claim endpoint changes
  only after an audited deployment exists and its address + ABI are deliberately configured.
- No file outside `contracts/` is touched by this branch.
