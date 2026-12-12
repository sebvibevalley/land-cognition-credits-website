// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

/// @notice Minimal ERC20 subset used by this contract: `transfer` and `balanceOf` only.
/// @dev Declared inline so this file has ZERO imports and compiles standalone (no OpenZeppelin).
interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title CognitionCreditDistributor
/// @notice Merkle distributor for LAND cognition credit claims, settling on Base.
/// @dev UNAUDITED reference implementation. It compiles and its unit tests pass in CI, but it has not
///      been audited or deployed, and it is not wired to any live site surface. It is an alternative
///      reference implementation, not a copy of any existing distributor artifact.
contract CognitionCreditDistributor {
    /// @notice One claim window plus its frozen allocation root.
    struct Epoch {
        bytes32 merkleRoot;
        uint64 claimOpenAt;
        uint64 claimCloseAt;
        uint256 totalClaimed;
    }

    // -----------------------------------------------------------------------
    // Storage
    // -----------------------------------------------------------------------
    /// @notice ERC20 credit token paid out by this contract.
    IERC20 public immutable creditToken;
    /// @notice Address allowed to open epochs, pause and rotate admin.
    address public admin;
    /// @notice Address that must call `acceptAdmin()` to become admin.
    address public pendingAdmin;
    /// @notice When true, `claim()` reverts.
    bool public paused;

    mapping(uint256 => Epoch) private epochData;
    mapping(uint256 => mapping(address => bool)) public isClaimed;
    mapping(uint256 => mapping(address => uint256)) public claimedAmount;

    /// @notice True once `closeEpoch` has been called for an epoch.
    mapping(uint256 => bool) public epochClosed;
    /// @notice Number of configured epochs whose claim window has not been closed yet.
    /// @dev Kept as a counter so `recoverUnclaimed` can prove no window is still open in O(1),
    ///      without scanning every epoch id ever used.
    uint256 public openEpochCount;

    /// @notice Highest epoch id that has been configured.
    uint256 public lastEpochId;

    /// @notice Longest claim window a single epoch may declare (3650 days).
    uint256 public constant MAX_CLAIM_WINDOW = 3650 days;
    /// @notice Hard cap on merkle proof depth; bounds the verification loop.
    uint256 public constant MAX_PROOF_DEPTH = 32;

    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------
    event Claimed(uint256 indexed epochId, address indexed account, uint256 amount, uint256 index);
    event MerkleRootUpdated(uint256 indexed epochId, bytes32 merkleRoot, uint64 claimOpenAt, uint64 claimCloseAt);
    event EpochClosed(uint256 indexed epochId, uint64 claimCloseAt);
    event Paused(bool paused);
    event AdminTransferProposed(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event FundsRecovered(address indexed to, uint256 amount);

    modifier onlyAdmin() {
        require(msg.sender == admin, "CognitionCreditDistributor: not admin");
        _;
    }

    /// @notice Deploy a distributor.
    /// @param creditTokenAddress ERC20 credit token paid out by this contract.
    /// @param adminAddress Address allowed to open epochs, pause and rotate admin.
    /// @dev The recommended admin holder is a multisig or a timelock, never a bare EOA.
    ///      This contract never mints: it must be pre-funded with the epoch allocation
    ///      before the claim window opens (the treasury transfers credits in).
    ///      The token address must be a contract: a typo would otherwise deploy a distributor
    ///      that reverts on every payout instead of failing here.
    constructor(address creditTokenAddress, address adminAddress) {
        require(creditTokenAddress != address(0), "CognitionCreditDistributor: zero token");
        require(creditTokenAddress.code.length > 0, "CognitionCreditDistributor: token has no code");
        require(adminAddress != address(0), "CognitionCreditDistributor: zero admin");
        creditToken = IERC20(creditTokenAddress);
        admin = adminAddress;
        emit AdminTransferred(address(0), adminAddress);
    }

    /// @notice Freeze the allocation root and the claim window for `epochId`.
    /// @param epochId Monotonic epoch identifier chosen by the admin.
    /// @param root Merkle root of the off-chain allocation snapshot.
    /// @param openAt Unix seconds at which claims open.
    /// @param closeAt Unix seconds at which claims close.
    /// @dev Admin only. Recommended caller is a multisig or a timelock: the root setter is fully
    ///      trusted at epoch open, because it decides who is entitled to how many credits.
    ///      An epoch id is configurable exactly once. The root and the window are immutable after
    ///      that, so a closed window cannot be reopened and a published allocation cannot be
    ///      rewritten under a claim already made. A correction requires a new epoch id.
    function setEpoch(uint256 epochId, bytes32 root, uint64 openAt, uint64 closeAt) external onlyAdmin {
        require(root != bytes32(0), "CognitionCreditDistributor: zero root");
        require(closeAt > openAt, "CognitionCreditDistributor: invalid window");
        require(uint256(closeAt) > block.timestamp, "CognitionCreditDistributor: window already closed");
        require(uint256(closeAt) - uint256(openAt) <= MAX_CLAIM_WINDOW, "CognitionCreditDistributor: window too long");

        Epoch storage epoch = epochData[epochId];
        require(
            epoch.merkleRoot == bytes32(0),
            epoch.totalClaimed > 0
                ? "CognitionCreditDistributor: root frozen after claims"
                : "CognitionCreditDistributor: epoch already configured"
        );

        epoch.merkleRoot = root;
        epoch.claimOpenAt = openAt;
        epoch.claimCloseAt = closeAt;
        openEpochCount += 1;
        if (epochId > lastEpochId) {
            lastEpochId = epochId;
        }
        emit MerkleRootUpdated(epochId, root, openAt, closeAt);
    }

    /// @notice End the claim window of `epochId` early, or record that it has already ended.
    /// @param epochId Epoch to close.
    /// @dev Admin only. Recommended caller is a multisig or a timelock. The window can only be
    ///      shortened, never extended: an already closed epoch stays closed. Calling this on an
    ///      epoch whose window expired on its own is safe and is what releases the epoch from
    ///      `openEpochCount`, which `recoverUnclaimed` requires.
    function closeEpoch(uint256 epochId) external onlyAdmin {
        Epoch storage epoch = epochData[epochId];
        require(epoch.merkleRoot != bytes32(0), "CognitionCreditDistributor: epoch not configured");
        uint64 newClose = uint64(block.timestamp);
        if (epoch.claimCloseAt < newClose) {
            newClose = epoch.claimCloseAt;
        }
        epoch.claimCloseAt = newClose;
        if (!epochClosed[epochId]) {
            epochClosed[epochId] = true;
            openEpochCount -= 1;
        }
        emit EpochClosed(epochId, newClose);
    }

    /// @notice Move credits that were never claimed out of the contract.
    /// @param to Recipient of the recovered credits (normally the treasury).
    /// @param amount Amount of credit token to transfer, in token base units.
    /// @dev Admin only, and only while the contract is paused AND no configured epoch is still
    ///      open. Recommended caller is a multisig or a timelock. This cannot be used to drain a
    ///      live claim window, not even a window opened by an earlier epoch id than the latest one.
    function recoverUnclaimed(address to, uint256 amount) external onlyAdmin {
        require(paused, "CognitionCreditDistributor: not paused");
        require(to != address(0), "CognitionCreditDistributor: zero recipient");
        require(amount > 0, "CognitionCreditDistributor: zero amount");
        require(openEpochCount == 0, "CognitionCreditDistributor: claim window still open");
        _safeTransfer(to, amount);
        emit FundsRecovered(to, amount);
    }

    /// @notice Step 1 of admin rotation: nominate `newAdmin`.
    /// @param newAdmin Address that will be able to call `acceptAdmin()`.
    /// @dev Admin only. Recommended caller is a multisig or a timelock. The current admin keeps
    ///      its powers until the nominee accepts.
    function transferAdmin(address newAdmin) external onlyAdmin {
        require(newAdmin != address(0), "CognitionCreditDistributor: zero admin");
        pendingAdmin = newAdmin;
        emit AdminTransferProposed(admin, newAdmin);
    }

    /// @notice Step 2 of admin rotation: accept the nomination.
    /// @dev Callable only by `pendingAdmin`. Recommended flow is a multisig (or timelock) that
    ///      nominates the new admin, which must be a contract the site trusts to hold admin.
    function acceptAdmin() external {
        require(pendingAdmin != address(0) && msg.sender == pendingAdmin, "CognitionCreditDistributor: not pending admin");
        address previous = admin;
        admin = msg.sender;
        pendingAdmin = address(0);
        emit AdminTransferred(previous, msg.sender);
    }

    /// @notice Pause all claims.
    /// @dev Admin only. Recommended caller is a multisig or a timelock. Use this to stop payouts
    ///      while investigating a problem; `recoverUnclaimed` requires the paused state.
    function pause() external onlyAdmin {
        require(!paused, "CognitionCreditDistributor: already paused");
        paused = true;
        emit Paused(true);
    }

    /// @notice Resume claims.
    /// @dev Admin only. Recommended caller is a multisig or a timelock.
    function unpause() external onlyAdmin {
        require(paused, "CognitionCreditDistributor: not paused");
        paused = false;
        emit Paused(false);
    }

    /// @notice Claim the credit allocation of one leaf of an epoch's merkle root.
    /// @param epochId Epoch the claim belongs to.
    /// @param index Position of the leaf in the sorted allocation snapshot.
    /// @param amount Claimed amount in token base units (must equal the frozen leaf amount).
    /// @param proof Merkle proof of the leaf, sibling hashes bottom-up.
    /// @dev Leaf = keccak256(abi.encodePacked(index, msg.sender, amount)). Sibling hashing is
    ///      sorted: keccak256(abi.encodePacked(smaller, larger)).
    function claim(uint256 epochId, uint256 index, uint256 amount, bytes32[] calldata proof) external {
        require(!paused, "CognitionCreditDistributor: paused");
        Epoch storage epoch = epochData[epochId];
        require(epoch.merkleRoot != bytes32(0), "CognitionCreditDistributor: epoch not configured");
        require(block.timestamp >= uint256(epoch.claimOpenAt), "CognitionCreditDistributor: claim not open");
        require(block.timestamp <= uint256(epoch.claimCloseAt), "CognitionCreditDistributor: claim window closed");
        require(!isClaimed[epochId][msg.sender], "CognitionCreditDistributor: already claimed");
        require(amount > 0, "CognitionCreditDistributor: zero amount");
        require(proof.length <= MAX_PROOF_DEPTH, "CognitionCreditDistributor: proof too deep");

        bytes32 leaf = keccak256(abi.encodePacked(index, msg.sender, amount));
        require(_verifyProof(epoch.merkleRoot, leaf, proof), "CognitionCreditDistributor: invalid proof");

        // Effects before interactions.
        isClaimed[epochId][msg.sender] = true;
        claimedAmount[epochId][msg.sender] += amount;
        epoch.totalClaimed += amount;

        _safeTransfer(msg.sender, amount);

        emit Claimed(epochId, msg.sender, amount, index);
    }

    /// @notice Pre-check a claim without sending a transaction.
    /// @param epochId Epoch the claim would belong to.
    /// @param index Position of the leaf in the sorted allocation snapshot.
    /// @param account Address that would claim.
    /// @param amount Amount that would be claimed, in token base units.
    /// @param proof Merkle proof of the leaf, sibling hashes bottom-up.
    /// @return True when the claim would currently succeed, false otherwise.
    function verify(uint256 epochId, uint256 index, address account, uint256 amount, bytes32[] calldata proof) external view returns (bool) {
        Epoch storage epoch = epochData[epochId];
        if (epoch.merkleRoot == bytes32(0)) return false;
        if (block.timestamp < uint256(epoch.claimOpenAt)) return false;
        if (block.timestamp > uint256(epoch.claimCloseAt)) return false;
        if (isClaimed[epochId][account]) return false;
        if (amount == 0) return false;
        if (proof.length > MAX_PROOF_DEPTH) return false;
        bytes32 leaf = keccak256(abi.encodePacked(index, account, amount));
        return _verifyProof(epoch.merkleRoot, leaf, proof);
    }

    /// @notice Read the full state of an epoch.
    /// @param epochId Epoch to read.
    /// @return merkleRoot Merkle root frozen for the epoch.
    /// @return claimOpenAt Unix seconds at which claims open.
    /// @return claimCloseAt Unix seconds at which claims close.
    /// @return totalClaimed Credits claimed so far in the epoch, in token base units.
    function epochInfo(uint256 epochId) external view returns (bytes32 merkleRoot, uint64 claimOpenAt, uint64 claimCloseAt, uint256 totalClaimed) {
        Epoch storage epoch = epochData[epochId];
        return (epoch.merkleRoot, epoch.claimOpenAt, epoch.claimCloseAt, epoch.totalClaimed);
    }

    /// @notice Merkle root frozen for an epoch (zero if the epoch was never configured).
    /// @param epochId Epoch to read.
    /// @return The epoch merkle root.
    function rootOf(uint256 epochId) external view returns (bytes32) {
        return epochData[epochId].merkleRoot;
    }

    function _verifyProof(bytes32 root, bytes32 leaf, bytes32[] calldata proof) internal pure returns (bool) {
        bytes32 computed = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 sibling = proof[i];
            computed = computed <= sibling
                ? keccak256(abi.encodePacked(computed, sibling))
                : keccak256(abi.encodePacked(sibling, computed));
        }
        return computed == root;
    }

    /// @dev Transfers `amount` credits to `to` and proves the transfer really happened:
    ///      accepts tokens that return nothing, and rejects tokens that return true without
    ///      moving balances. Fee-on-transfer and rebasing tokens are not supported.
    function _safeTransfer(address to, uint256 amount) private {
        uint256 balanceBefore = creditToken.balanceOf(to);
        (bool success, bytes memory returnData) = address(creditToken).call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!success) {
            if (returnData.length >= 32) {
                assembly {
                    revert(add(returnData, 0x20), mload(returnData))
                }
            }
            revert("CognitionCreditDistributor: token transfer failed");
        }
        if (returnData.length >= 32) {
            require(abi.decode(returnData, (bool)), "CognitionCreditDistributor: token transfer returned false");
        }
        uint256 balanceAfter = creditToken.balanceOf(to);
        require(balanceAfter >= balanceBefore, "CognitionCreditDistributor: token balance decreased");
        require(balanceAfter - balanceBefore == amount, "CognitionCreditDistributor: token amount not credited");
    }
}
