const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 24 * 60 * 60;
const REASON = "CognitionCreditDistributor: ";

// Fixture clocks must come from the chain, not from Date.now(). hardhat's evm_increaseTime
// is cumulative for the whole test file, so a test that jumps two days forward leaves every
// later test in a chain that is two days ahead of wall clock: a window built from Date.now()
// then looks already closed and setEpoch reverts. Run 48949028416 failed exactly that way.
async function chainNow() {
  const block = await ethers.provider.getBlock("latest");
  return block.timestamp;
}

// Guards added after compile+test went green on 69b4301. Each one covers a hole that the
// original suite could not see, because the original suite only ever used one epoch and one
// window at a time.
describe("CognitionCreditDistributor scaffold guards", function () {
  let owner, alice, bob;
  let token, distributor;

  beforeEach(async function () {
    [owner, alice, bob] = await ethers.getSigners();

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
      const openAt = await chainNow();
      const closeAt = openAt + DAY;
      await distributor.setEpoch(1, ethers.keccak256("0x01"), openAt, closeAt);
      await expect(distributor.setEpoch(1, ethers.keccak256("0x02"), openAt, closeAt)).to.be.revertedWith(
        REASON + "epoch already configured",
      );
      await expect(distributor.setEpoch(1, ethers.keccak256("0x01"), openAt, closeAt)).to.be.revertedWith(
        REASON + "epoch already configured",
      );
      expect(await distributor.rootOf(1)).to.equal(ethers.keccak256("0x01"));
      expect(await distributor.openEpochCount()).to.equal(1n);
    });

    it("cannot reopen a window it just closed", async function () {
      const openAt = await chainNow();
      const closeAt = openAt + 30 * DAY;
      const root = ethers.keccak256("0x03");
      await distributor.setEpoch(1, root, openAt, closeAt);
      await distributor.closeEpoch(1);
      expect((await distributor.epochInfo(1)).claimCloseAt).to.be.lte(BigInt(closeAt));
      await expect(distributor.setEpoch(1, root, openAt, closeAt)).to.be.revertedWith(
        REASON + "epoch already configured",
      );
    });
  });

  describe("recoverUnclaimed", function () {
    it("refuses while an earlier epoch is still open, even after the latest is closed", async function () {
      const openAt = await chainNow();
      await distributor.setEpoch(1, ethers.keccak256("0x04"), openAt, openAt + 30 * DAY);
      await distributor.setEpoch(2, ethers.keccak256("0x05"), openAt, openAt + DAY);
      expect(await distributor.openEpochCount()).to.equal(2n);

      await distributor.pause();
      await distributor.closeEpoch(2);
      expect(await distributor.openEpochCount()).to.equal(1n);

      await ethers.provider.send("evm_increaseTime", [2 * DAY]);
      await ethers.provider.send("evm_mine", []);

      await expect(distributor.recoverUnclaimed(await bob.getAddress(), 1n)).to.be.revertedWith(
        REASON + "claim window still open",
      );

      await distributor.closeEpoch(1);
      expect(await distributor.openEpochCount()).to.equal(0n);
      await distributor.recoverUnclaimed(await bob.getAddress(), 1n);
      expect(await token.balanceOf(await bob.getAddress())).to.equal(1n);
    });

    it("counts a closed epoch once, so a repeated close cannot underflow the counter", async function () {
      const openAt = await chainNow();
      await distributor.setEpoch(1, ethers.keccak256("0x06"), openAt, openAt + DAY);
      await distributor.closeEpoch(1);
      await distributor.closeEpoch(1);
      expect(await distributor.openEpochCount()).to.equal(0n);
      await distributor.pause();
      await distributor.recoverUnclaimed(await bob.getAddress(), 1n);
      expect(await token.balanceOf(await bob.getAddress())).to.equal(1n);
    });
  });
});
