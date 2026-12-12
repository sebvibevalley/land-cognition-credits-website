const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 24 * 60 * 60;
const REASON = "CognitionCreditDistributor: ";

// Fixture clocks must come from the chain, not from Date.now(). hardhat's evm_increaseTime
// is cumulative for the whole test file, so a test that jumps days forward leaves every
// later test in a chain that is days ahead of wall clock, and a window built from Date.now()
// then looks already closed. Run 48949028416 failed exactly that way.
async function chainNow() {
  const block = await ethers.provider.getBlock("latest");
  return Number(block.timestamp);
}

async function advance(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

// Guards that exist because of the static audit. Each one covers a hole the original suite
// could not see, because it only ever used one epoch and one window at a time.
//
// The recovery guard is enforced by time rather than by an admin-maintained counter:
// maxClaimCloseAt keeps the latest close time ever configured and only ever grows, so
// nothing can be recovered until every window ever declared has expired. That needs no
// closeEpoch calls and cannot drift out of sync with the epoch table.
describe("CognitionCreditDistributor scaffold guards", function () {
  let owner, alice, bob;
  let token, distributor;
  let T, alloc;

  beforeEach(async function () {
    [owner, alice, bob] = await ethers.getSigners();
    T = await chainNow();
    alloc = ethers.parseUnits("5000", 18);

    const Mock = await ethers.getContractFactory("MockERC20");
    token = await Mock.deploy();
    await token.waitForDeployment();

    const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
    distributor = await Factory.deploy(await token.getAddress(), await owner.getAddress());
    await distributor.waitForDeployment();

    await token.mint(await distributor.getAddress(), ethers.parseUnits("1000000", 18));
  });

  describe("constructor", function () {
    it("rejects a token address that holds no code", async function () {
      const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
      await expect(Factory.deploy(await alice.getAddress(), await owner.getAddress())).to.be.revertedWith(
        REASON + "token has no code",
      );
    });
  });

  describe("setEpoch immutability", function () {
    it("configures an epoch exactly once, even before any claim", async function () {
      const rootA = ethers.keccak256("0x01");
      await distributor.setEpoch(1, rootA, T, T + DAY, alloc);

      await expect(distributor.setEpoch(1, ethers.keccak256("0x02"), T, T + DAY, alloc)).to.be.revertedWith(
        REASON + "root immutable once set",
      );
      await expect(distributor.setEpoch(1, rootA, T, T + DAY, alloc + 1n)).to.be.revertedWith(
        REASON + "allocation immutable once set",
      );
      expect(await distributor.rootOf(1)).to.equal(rootA);
      expect((await distributor.epochInfo(1)).totalAllocated).to.equal(alloc);
    });

    it("cannot reopen a window it just closed", async function () {
      const root = ethers.keccak256("0x03");
      await distributor.setEpoch(1, root, T, T + 30 * DAY, alloc);
      await distributor.closeEpoch(1);
      expect((await distributor.epochInfo(1)).claimCloseAt).to.be.lte(BigInt(T + 30 * DAY));

      // Same root, same allocation, a fresh window: still refused, because the epoch is closed.
      await expect(distributor.setEpoch(1, root, T + 2 * DAY, T + 3 * DAY, alloc)).to.be.revertedWith(
        REASON + "epoch already closed",
      );
    });
  });

  describe("recoverUnclaimed", function () {
    it("refuses while an earlier epoch is still open, even after the latest is closed", async function () {
      await distributor.setEpoch(1, ethers.keccak256("0x04"), T, T + 30 * DAY, alloc);
      await distributor.setEpoch(2, ethers.keccak256("0x05"), T, T + DAY, alloc);

      await distributor.pause();
      await distributor.closeEpoch(2);
      await advance(2 * DAY);

      // Epoch 2 is closed and its window is long gone; epoch 1 is still open until T + 30 days.
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), 1n)).to.be.revertedWith(
        REASON + "claim window still open",
      );

      await advance(28 * DAY);
      await distributor.recoverUnclaimed(await bob.getAddress(), 1n);
      expect(await token.balanceOf(await bob.getAddress())).to.equal(1n);
    });

    it("needs time, not closeEpoch calls, before it will release anything", async function () {
      await distributor.setEpoch(1, ethers.keccak256("0x06"), T, T + DAY, alloc);
      await distributor.pause();
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), 1n)).to.be.revertedWith(
        REASON + "claim window still open",
      );

      // Closing early does not lower the barrier either: recovery waits for the nominal close.
      await distributor.closeEpoch(1);
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), 1n)).to.be.revertedWith(
        REASON + "claim window still open",
      );

      await advance(DAY + 60);
      await distributor.recoverUnclaimed(await bob.getAddress(), 1n);
      expect(await token.balanceOf(await bob.getAddress())).to.equal(1n);
    });

    it("refuses before any epoch was ever configured", async function () {
      await distributor.pause();
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), 1n)).to.be.revertedWith(
        REASON + "no epoch to recover from",
      );
    });
  });
});
