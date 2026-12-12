const { expect } = require("chai");
const { ethers } = require("hardhat");

const DAY = 24 * 60 * 60;

// hardhat-chai-matchers v2 matches a revert reason exactly, not by substring, so every
// expectation below has to spell out the contract's own prefix. Writing it once keeps the
// expectations readable and makes the coupling obvious.
const REASON = "CognitionCreditDistributor: ";

function leafHash(index, account, amount) {
  return ethers.keccak256(
    ethers.solidityPacked(["uint256", "address", "uint256"], [BigInt(index), account, BigInt(amount)]),
  );
}

function pairHash(a, b) {
  const [x, y] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a];
  return ethers.keccak256(ethers.concat([x, y]));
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

const now = () => Math.floor(Date.now() / 1000);

describe("CognitionCreditDistributor (unaudited reference implementation)", function () {
  let owner, alice, bob;
  let token, distributor;
  let root, levels;
  let amounts;

  beforeEach(async function () {
    [owner, alice, bob] = await ethers.getSigners();

    const Mock = await ethers.getContractFactory("MockERC20");
    token = await Mock.deploy();
    await token.waitForDeployment();

    const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
    distributor = await Factory.deploy(await token.getAddress(), await owner.getAddress());
    await distributor.waitForDeployment();

    await token.mint(await distributor.getAddress(), ethers.parseUnits("1000000", 18));

    amounts = [
      ethers.parseUnits("1000", 18),
      ethers.parseUnits("2000", 18),
      ethers.parseUnits("3000", 18),
    ];
    const hashes = [
      leafHash(0, await alice.getAddress(), amounts[0]),
      leafHash(1, await bob.getAddress(), amounts[1]),
      leafHash(2, await owner.getAddress(), amounts[2]),
    ];
    levels = buildLevels(hashes);
    root = levels[levels.length - 1][0];
  });

  describe("constructor", function () {
    it("rejects a zero token or zero admin", async function () {
      const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
      await expect(Factory.deploy(ethers.ZeroAddress, await owner.getAddress())).to.be.revertedWith(REASON + "zero token");
      await expect(Factory.deploy(await token.getAddress(), ethers.ZeroAddress)).to.be.revertedWith(REASON + "zero admin");
    });
  });

  describe("setEpoch", function () {
    it("rejects callers that are not the admin", async function () {
      await expect(distributor.connect(alice).setEpoch(1, root, now(), now() + DAY)).to.be.revertedWith(REASON + "not admin");
    });

    it("rejects a zero root", async function () {
      await expect(distributor.setEpoch(1, ethers.ZeroHash, now(), now() + DAY)).to.be.revertedWith(REASON + "zero root");
    });

    it("rejects a non-increasing window", async function () {
      await expect(distributor.setEpoch(1, root, now() + DAY, now() + DAY)).to.be.revertedWith(REASON + "invalid window");
    });

    it("rejects a window that already closed", async function () {
      await expect(distributor.setEpoch(1, root, now() - 2 * DAY, now() - DAY)).to.be.revertedWith(
        REASON + "window already closed",
      );
    });

    it("rejects a window longer than MAX_CLAIM_WINDOW", async function () {
      const start = now();
      await expect(distributor.setEpoch(1, root, start, start + 3651 * DAY)).to.be.revertedWith(REASON + "window too long");
    });

    it("stores the root, the window and advances lastEpochId", async function () {
      const openAt = now();
      const closeAt = openAt + 30 * DAY;
      await expect(distributor.setEpoch(1, root, openAt, closeAt)).to.emit(distributor, "MerkleRootUpdated").withArgs(
        1,
        root,
        openAt,
        closeAt,
      );
      expect(await distributor.rootOf(1)).to.equal(root);
      expect(await distributor.lastEpochId()).to.equal(1n);
      const info = await distributor.epochInfo(1);
      expect(info.merkleRoot).to.equal(root);
      expect(info.claimOpenAt).to.equal(BigInt(openAt));
      expect(info.claimCloseAt).to.equal(BigInt(closeAt));
      expect(info.totalClaimed).to.equal(0n);
    });

    it("keeps lastEpochId at the maximum epoch id seen", async function () {
      await distributor.setEpoch(5, root, now(), now() + DAY);
      expect(await distributor.lastEpochId()).to.equal(5n);
      await distributor.setEpoch(2, root, now(), now() + DAY);
      expect(await distributor.lastEpochId()).to.equal(5n);
    });

    it("freezes the root once the epoch has claims", async function () {
      const openAt = now();
      await distributor.setEpoch(1, root, openAt, openAt + DAY);
      await distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0));
      await expect(distributor.setEpoch(1, ethers.keccak256("0x1234"), openAt, openAt + DAY)).to.be.revertedWith(
        REASON + "root frozen after claims",
      );
    });
  });

  describe("claim", function () {
    beforeEach(async function () {
      const openAt = now();
      await distributor.setEpoch(1, root, openAt, openAt + 30 * DAY);
    });

    it("pays out, marks the leaf claimed and emits Claimed", async function () {
      const proof = proofFor(levels, 0);
      await expect(distributor.connect(alice).claim(1, 0, amounts[0], proof)).to.emit(distributor, "Claimed").withArgs(
        1,
        await alice.getAddress(),
        amounts[0],
        0,
      );
      expect(await token.balanceOf(await alice.getAddress())).to.equal(amounts[0]);
      expect(await distributor.isClaimed(1, await alice.getAddress())).to.equal(true);
      expect(await distributor.claimedAmount(1, await alice.getAddress())).to.equal(amounts[0]);
      expect((await distributor.epochInfo(1)).totalClaimed).to.equal(amounts[0]);
    });

    it("rejects a second claim from the same address", async function () {
      await distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0));
      await expect(distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "already claimed",
      );
    });

    it("rejects an invalid proof", async function () {
      await expect(
        distributor.connect(alice).claim(1, 0, amounts[0], [ethers.keccak256("0xdeadbeef")]),
      ).to.be.revertedWith(REASON + "invalid proof");
    });

    it("rejects an amount that does not match the frozen leaf", async function () {
      await expect(distributor.connect(alice).claim(1, 0, amounts[0] + 1n, proofFor(levels, 0))).to.be.revertedWith(
        REASON + "invalid proof",
      );
    });

    it("rejects a zero amount", async function () {
      await expect(distributor.connect(alice).claim(1, 0, 0n, proofFor(levels, 0))).to.be.revertedWith(REASON + "zero amount");
    });

    it("rejects a claim for an epoch that was never configured", async function () {
      await expect(distributor.connect(alice).claim(9, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "epoch not configured",
      );
    });

    it("rejects a claim before the window opens", async function () {
      const openAt = now() + 3600;
      await distributor.setEpoch(2, root, openAt, openAt + DAY);
      await expect(distributor.connect(alice).claim(2, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "claim not open",
      );
    });

    it("rejects a claim after the window closed", async function () {
      await distributor.closeEpoch(1);
      await ethers.provider.send("evm_increaseTime", [3600]);
      await ethers.provider.send("evm_mine", []);
      await expect(distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "claim window closed",
      );
    });

    it("rejects a claim while paused", async function () {
      await distributor.pause();
      await expect(distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "paused",
      );
    });
  });

  describe("verify", function () {
    it("pre-checks a claim without a transaction", async function () {
      const openAt = now();
      await distributor.setEpoch(1, root, openAt, openAt + DAY);
      expect(await distributor.verify(1, 0, await alice.getAddress(), amounts[0], proofFor(levels, 0))).to.equal(true);
      expect(await distributor.verify(1, 0, await bob.getAddress(), amounts[0], proofFor(levels, 0))).to.equal(false);
      expect(await distributor.verify(1, 0, await alice.getAddress(), amounts[0] + 1n, proofFor(levels, 0))).to.equal(
        false,
      );
      expect(await distributor.verify(2, 0, await alice.getAddress(), amounts[0], proofFor(levels, 0))).to.equal(false);
      await distributor.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0));
      expect(await distributor.verify(1, 0, await alice.getAddress(), amounts[0], proofFor(levels, 0))).to.equal(false);
    });
  });

  describe("admin", function () {
    it("rotates the admin in two steps", async function () {
      await expect(distributor.transferAdmin(await alice.getAddress())).to.emit(distributor, "AdminTransferProposed");
      expect(await distributor.admin()).to.equal(await owner.getAddress());
      await expect(distributor.connect(alice).acceptAdmin()).to.emit(distributor, "AdminTransferred");
      expect(await distributor.admin()).to.equal(await alice.getAddress());
      expect(await distributor.pendingAdmin()).to.equal(ethers.ZeroAddress);
    });

    it("rejects acceptAdmin from anybody but the nominee", async function () {
      await distributor.transferAdmin(await alice.getAddress());
      await expect(distributor.connect(bob).acceptAdmin()).to.be.revertedWith(REASON + "not pending admin");
    });

    it("pauses and unpauses", async function () {
      await expect(distributor.pause()).to.emit(distributor, "Paused").withArgs(true);
      expect(await distributor.paused()).to.equal(true);
      await expect(distributor.unpause()).to.emit(distributor, "Paused").withArgs(false);
      expect(await distributor.paused()).to.equal(false);
    });

    it("only closes a window, never extends it", async function () {
      const openAt = now();
      const closeAt = openAt + 30 * DAY;
      await distributor.setEpoch(1, root, openAt, closeAt);
      await distributor.closeEpoch(1);
      expect((await distributor.epochInfo(1)).claimCloseAt).to.be.lte(BigInt(closeAt));
    });

    it("only recovers unclaimed funds while paused and after the last window closed", async function () {
      const openAt = now();
      await distributor.setEpoch(1, root, openAt, openAt + DAY);
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), amounts[0])).to.be.revertedWith(
        REASON + "not paused",
      );
      await distributor.pause();
      await expect(distributor.recoverUnclaimed(await bob.getAddress(), amounts[0])).to.be.revertedWith(
        REASON + "claim window still open",
      );
      await distributor.closeEpoch(1);
      await ethers.provider.send("evm_increaseTime", [60]);
      await ethers.provider.send("evm_mine", []);
      await distributor.recoverUnclaimed(await bob.getAddress(), amounts[0]);
      expect(await token.balanceOf(await bob.getAddress())).to.equal(amounts[0]);
    });
  });

  describe("non-standard credit tokens", function () {
    it("accepts a token whose transfer returns no data", async function () {
      const NoReturn = await ethers.getContractFactory("MockNoReturnERC20");
      const weird = await NoReturn.deploy();
      await weird.waitForDeployment();
      const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
      const d = await Factory.deploy(await weird.getAddress(), await owner.getAddress());
      await d.waitForDeployment();
      await weird.mint(await d.getAddress(), ethers.parseUnits("1000000", 18));
      const openAt = now();
      await d.setEpoch(1, root, openAt, openAt + DAY);
      await d.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0));
      expect(await weird.balanceOf(await alice.getAddress())).to.equal(amounts[0]);
    });

    it("rejects a token that reports success without moving balances", async function () {
      const Lying = await ethers.getContractFactory("MockLyingERC20");
      const liar = await Lying.deploy();
      await liar.waitForDeployment();
      const Factory = await ethers.getContractFactory("CognitionCreditDistributor");
      const d = await Factory.deploy(await liar.getAddress(), await owner.getAddress());
      await d.waitForDeployment();
      await liar.mint(await d.getAddress(), ethers.parseUnits("1000000", 18));
      const openAt = now();
      await d.setEpoch(1, root, openAt, openAt + DAY);
      await expect(d.connect(alice).claim(1, 0, amounts[0], proofFor(levels, 0))).to.be.revertedWith(
        REASON + "token amount not credited",
      );
    });
  });
});
