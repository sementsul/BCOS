// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address recipient, uint256 amount) external returns (bool);
    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool);
}

/**
 * @title BcosBridge
 * @notice Symmetric bridge between BCOS (logical chain ID 32902) and an EVM
 *         settlement chain such as BSC (97) or Base (8453).
 *
 * Trust model
 * -----------
 * - **Source of truth.** Each direction's authority is the opposite chain's
 *   finalized block. Before a release is allowed, the source block hash must
 *   have been anchored on this chain, and the anchor must itself be buried at
 *   least `finalityConfirmations` blocks deep here. A source block that is
 *   later reorganized out therefore cannot cash out.
 * - **Secret.** One secret seed derives the validator key set. Only the
 *   **public** keys live on chain; the secret never enters a contract and never
 *   appears in a transaction. A threshold of validator signatures is required
 *   for every release and every checkpoint anchor.
 * - **Recording in the opposite chain.** The consumed message identity and the
 *   inbound nonce are stored on this chain, so a replay or an out-of-order
 *   message is rejected.
 *
 * The contract is deployable unchanged on BCOS, BSC and Base; the chain
 * identity is a constructor parameter, never hard-coded.
 *
 * This is a committee-style finality design. It is not a light client and not
 * a validity proof: the trust assumption is that a threshold of the validator
 * set is honest and that the source chain's finality depth is respected off
 * chain. That assumption must be disclosed to users.
 */
contract BcosBridge {
    struct Message {
        uint64 sourceChainId;
        bytes32 sourceBlockHash;
        uint32 sourceLogIndex;
        address recipient;
        address token;
        uint256 amount;
        uint256 destinationNonce;
    }

    bytes32 public constant MESSAGE_DOMAIN = keccak256(bytes("BCOS_BRIDGE_V2"));
    uint256 public constant MAX_VALIDATORS = 32;

    address[] public validators;
    mapping(address => bool) public isValidator;
    /// @notice The number of validator signatures a message needs.
    /// @dev The owner may rotate the committee, but the threshold can never be
    ///      higher than the committee can reach.
    uint256 public threshold;
    uint64 public immutable localChainId;
    uint64 public immutable remoteChainId;
    address public immutable localToken;
    address public immutable remoteToken;
    /// @notice Blocks that an anchor must be buried under on this chain.
    uint256 public immutable finalityConfirmations;

    uint256 public outboundNonce;
    uint256 public inboundNonce;

    struct Checkpoint {
        uint64 sourceChainId;
        bytes32 sourceBlockHash;
        uint64 anchoredAtBlock;
        bool valid;
    }

    mapping(bytes32 => Checkpoint) public checkpoints;
    mapping(bytes32 => bool) public consumedMessages;
    mapping(uint256 => bool) public consumedInboundNonces;

    event ValidatorsUpdated(address[] validators, uint256 threshold);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Deposited(
        uint64 indexed sourceChainId,
        uint256 indexed nonce,
        address indexed recipient,
        address token,
        uint256 amount,
        bytes32 sourceBlockHash,
        uint32 sourceLogIndex
    );
    event Released(
        uint64 indexed sourceChainId,
        uint256 indexed nonce,
        address indexed recipient,
        address token,
        uint256 amount,
        bytes32 sourceBlockHash,
        uint32 sourceLogIndex
    );
    event CheckpointAnchored(
        uint64 indexed sourceChainId,
        bytes32 indexed sourceBlockHash,
        uint64 anchoredAtBlock
    );

    error InvalidValidator();
    error InvalidChainPair();
    error InvalidAmount();
    error InvalidRecipient();
    error InvalidToken();
    error MessageAlreadyConsumed();
    error InboundNonceMismatch();
    error InvalidSignature();
    error TransferFailed();
    error NotAValidator();
    error InsufficientSignatures();
    error CheckpointMissing();
    error CheckpointNotFinal();
    error InvalidThreshold();
    error TooManyValidators();
    error DuplicateValidator();
    error NotOwner();
    error NotPendingOwner();
    error SameOwner();
    error NoPendingOwner();
    error NativeAssetOnly();

    constructor(
        address owner_,
        address[] memory validators_,
        uint256 threshold_,
        uint64 localChainId_,
        uint64 remoteChainId_,
        address localToken_,
        address remoteToken_,
        uint256 finalityConfirmations_
    ) {
        if (owner_ == address(0)) revert NotOwner();
        if (validators_.length == 0 || validators_.length > MAX_VALIDATORS) {
            revert InvalidValidator();
        }
        if (threshold_ == 0 || threshold_ > validators_.length) revert InvalidThreshold();
        if (localChainId_ == 0 || remoteChainId_ == 0 || localChainId_ == remoteChainId_) {
            revert InvalidChainPair();
        }
        // The bridge names the chain it lives on. It may not claim a chain
        // that is not the one it was deployed to, otherwise a relayer would
        // anchor a block of the wrong network.
        if (uint64(block.chainid) != localChainId_) revert InvalidChainPair();
        for (uint256 index = 0; index < validators_.length; index += 1) {
            address validator = validators_[index];
            if (validator == address(0)) revert InvalidValidator();
            if (isValidator[validator]) revert DuplicateValidator();
            isValidator[validator] = true;
            validators.push(validator);
        }
        owner = owner_;
        validatorsCount = validators_.length;
        threshold = threshold_;
        localChainId = localChainId_;
        remoteChainId = remoteChainId_;
        localToken = localToken_;
        remoteToken = remoteToken_;
        finalityConfirmations = finalityConfirmations_;
        emit ValidatorsUpdated(validators_, threshold_);
    }

    uint256 public validatorsCount;

    /// @notice The account that may rotate the committee and hand the bridge over.
    /// @dev In production this is a multisig, so that no single key can change
    ///      the set of validators that guard the funds.
    address public owner;

    /// @notice The account that has been offered the ownership.
    address public pendingOwner;

    /// @notice The account that has been offered the publisher role.
    /// @dev The manifest keeps the same two step handover, so that a mistyped
    ///      address cannot lock the network out of its own manifest.
    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /**
     * @notice Accepts the native asset, which is how the destination side is
     *         funded when the bridge moves the native asset.
     */
    receive() external payable {}

    /**
     * @notice Offers the ownership to another account.
     * @dev The new owner has to accept, so that a wrong address cannot
     *      transfer the bridge to nobody.
     */
    function transferOwnership(address newOwner_) external onlyOwner {
        if (newOwner_ == address(0)) revert InvalidValidator();
        if (newOwner_ == owner) revert SameOwner();
        pendingOwner = newOwner_;
        emit OwnershipTransferStarted(owner, newOwner_);
    }

    /**
     * @notice Accepts the ownership that was offered.
     */
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address previous = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, owner);
    }

    /**
     * @notice Replaces the validator committee.
     * @dev Only the owner may do this, and the new set has to satisfy the same
     *      rules as the deployment: no duplicates, and a threshold that the
     *      committee can still reach.
     */
    function setValidators(address[] calldata newValidators, uint256 newThreshold) external onlyOwner {
        if (newValidators.length == 0 || newValidators.length > MAX_VALIDATORS) {
            revert InvalidValidator();
        }
        if (newThreshold == 0 || newThreshold > newValidators.length) revert InvalidThreshold();
        for (uint256 index = 0; index < newValidators.length; index += 1) {
            address validator = newValidators[index];
            if (validator == address(0)) revert InvalidValidator();
            for (uint256 other = 0; other < index; other += 1) {
                if (newValidators[other] == validator) revert DuplicateValidator();
            }
        }
        for (uint256 index = 0; index < validators.length; index += 1) {
            isValidator[validators[index]] = false;
        }
        delete validators;
        for (uint256 index = 0; index < newValidators.length; index += 1) {
            validators.push(newValidators[index]);
            isValidator[newValidators[index]] = true;
        }
        validatorsCount = newValidators.length;
        threshold = newThreshold;
        emit ValidatorsUpdated(newValidators, newThreshold);
    }

    /**
     * @notice Locks `amount` of the local token and starts a transfer to
     *         `recipient` on the remote chain.
     */
    function deposit(address recipient, uint256 amount) external payable returns (uint256 nonce) {
        if (recipient == address(0)) revert InvalidRecipient();
        if (amount == 0) revert InvalidAmount();

        nonce = outboundNonce++;
        if (localToken == address(0)) {
            // The native asset of the settlement chain.
            if (msg.value != amount) revert InvalidAmount();
        } else {
            if (msg.value != 0) revert InvalidAmount();
            IERC20 token = IERC20(localToken);
            uint256 balanceBefore = token.balanceOf(address(this));
            token.transferFrom(msg.sender, address(this), amount);
            uint256 received = token.balanceOf(address(this)) - balanceBefore;
            if (received != amount) revert TransferFailed();
        }

        emit Deposited(
            localChainId,
            nonce,
            recipient,
            remoteToken,
            amount,
            bytes32(0),
            0
        );
    }

    /**
     * @notice Records a finalized source block hash on this chain.
     * @dev The anchor becomes usable once it is `finalityConfirmations` blocks
     *      deep here, which is what stops a source-chain reorganization from
     *      being cashed out.
     */
    function anchorCheckpoint(
        uint64 sourceChainId_,
        bytes32 sourceBlockHash,
        bytes[] calldata signatures
    ) external {
        if (sourceChainId_ != remoteChainId) revert InvalidChainPair();
        bytes32 id = checkpointId(sourceChainId_, sourceBlockHash);
        Checkpoint storage checkpoint = checkpoints[id];
        if (checkpoint.valid) revert MessageAlreadyConsumed();

        bytes32 anchorDigest = keccak256(
            abi.encode(MESSAGE_DOMAIN, localChainId, remoteChainId, sourceChainId_, sourceBlockHash, "checkpoint")
        );
        _requireThreshold(anchorDigest, signatures);

        checkpoint.sourceChainId = sourceChainId_;
        checkpoint.sourceBlockHash = sourceBlockHash;
        checkpoint.anchoredAtBlock = uint64(block.number);
        checkpoint.valid = true;
        emit CheckpointAnchored(sourceChainId_, sourceBlockHash, uint64(block.number));
    }

    /**
     * @notice Releases tokens that the remote chain reported as finalized.
     */
    function release(Message calldata message, bytes[] calldata signatures) external {
        if (message.sourceChainId != remoteChainId) revert InvalidChainPair();
        if (message.amount == 0) revert InvalidAmount();
        if (message.recipient == address(0)) revert InvalidRecipient();
        if (message.token != localToken) revert InvalidToken();
        if (message.destinationNonce != inboundNonce) revert InboundNonceMismatch();

        bytes32 id = messageId(message);
        if (consumedMessages[id]) revert MessageAlreadyConsumed();
        if (consumedInboundNonces[message.destinationNonce]) revert MessageAlreadyConsumed();

        Checkpoint storage checkpoint = checkpoints[checkpointId(message.sourceChainId, message.sourceBlockHash)];
        if (!checkpoint.valid) revert CheckpointMissing();
        if (block.number < uint256(checkpoint.anchoredAtBlock) + finalityConfirmations) {
            revert CheckpointNotFinal();
        }

        _requireThreshold(digest(message), signatures);

        consumedMessages[id] = true;
        consumedInboundNonces[message.destinationNonce] = true;
        inboundNonce = message.destinationNonce + 1;

        if (localToken == address(0)) {
            (bool sent, ) = message.recipient.call{value: message.amount}("");
            if (!sent) revert TransferFailed();
        } else {
            IERC20(localToken).transfer(message.recipient, message.amount);
        }

        emit Released(
            message.sourceChainId,
            message.destinationNonce,
            message.recipient,
            localToken,
            message.amount,
            message.sourceBlockHash,
            message.sourceLogIndex
        );
    }

    /**
     * @notice Returns the digest the validators sign for a release message.
     */
    function digest(Message calldata message) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                MESSAGE_DOMAIN,
                localChainId,
                remoteChainId,
                message.sourceChainId,
                message.sourceBlockHash,
                message.sourceLogIndex,
                message.recipient,
                message.token,
                message.amount,
                message.destinationNonce
            )
        );
    }

    /**
     * @notice Returns the identity of a release message.
     */
    function messageId(Message calldata message) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                message.sourceChainId,
                message.sourceBlockHash,
                message.sourceLogIndex,
                message.destinationNonce
            )
        );
    }

    /**
     * @notice Returns the identity of a source checkpoint anchor.
     */
    function checkpointId(uint64 sourceChainId_, bytes32 sourceBlockHash) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId_, sourceBlockHash));
    }

    /**
     * @notice Returns whether a source checkpoint may currently be released.
     */
    function isCheckpointFinal(
        uint64 sourceChainId_,
        bytes32 sourceBlockHash
    ) external view returns (bool) {
        Checkpoint storage checkpoint = checkpoints[checkpointId(sourceChainId_, sourceBlockHash)];
        if (!checkpoint.valid) return false;
        return block.number >= uint256(checkpoint.anchoredAtBlock) + finalityConfirmations;
    }

    function _requireThreshold(bytes32 signedDigest, bytes[] calldata signatures) private view {
        if (signatures.length < threshold) revert InsufficientSignatures();
        address[] memory seen = new address[](signatures.length);
        uint256 accepted = 0;
        for (uint256 index = 0; index < signatures.length; index += 1) {
            bytes calldata signature = signatures[index];
            if (signature.length != 65) revert InvalidSignature();
            address recovered = ecrecover(
                signedDigest,
                uint8(signature[64]),
                bytes32(signature[0:32]),
                bytes32(signature[32:64])
            );
            if (recovered == address(0) || !isValidator[recovered]) revert InvalidSignature();
            bool duplicate = false;
            for (uint256 seenIndex = 0; seenIndex < accepted; seenIndex += 1) {
                if (seen[seenIndex] == recovered) duplicate = true;
            }
            if (duplicate) revert InvalidSignature();
            seen[accepted] = recovered;
            accepted += 1;
            if (accepted >= threshold) return;
        }
        revert InsufficientSignatures();
    }
}
