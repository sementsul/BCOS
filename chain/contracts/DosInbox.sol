// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract DosInbox {
    uint256 public constant MAX_CHUNK_BYTES = 12_000;
    uint32 public constant MAX_CHUNK_COUNT = 4_096;
    uint256 public constant MAX_ENVELOPE_BYTES = 12_000;
    uint256 public constant MAX_SNAPSHOT_URI_BYTES = 200;

    error EmptyValue();
    error InvalidChunk();
    error InvalidCheckpoint();
    error PayloadTooLarge();

    event ArtifactChunk(
        bytes32 indexed artifactId,
        bytes32 indexed artifactHash,
        uint32 chunkIndex,
        uint32 chunkCount,
        bytes data
    );

    /// @notice Number of distinct chunks published for an artifact.
    /// @dev Kept on chain so that a node can check the publication with a
    ///      single call instead of scanning the event log, which the public
    ///      endpoints rate limit. A chunk that is published again is ignored,
    ///      so the count and the log always agree.
    mapping(bytes32 => uint32) public publishedChunks;

    /// @notice Whether a specific chunk of an artifact is already published.
    mapping(bytes32 => mapping(uint32 => bool)) public chunkPublished;

    event DosTransaction(
        bytes32 indexed logicalTransactionHash,
        address indexed sender,
        bytes envelope
    );

    event StateSnapshotAnchored(
        bytes32 indexed snapshotHash,
        uint64 checkpointBlock,
        bytes32 checkpointBlockHash,
        uint32 stateSchema,
        uint32 vmVersion,
        string contentUri
    );

    function publishArtifact(
        bytes32 artifactId,
        bytes32 artifactHash,
        uint32 chunkIndex,
        uint32 chunkCount,
        bytes calldata data
    ) external {
        if (artifactId == bytes32(0) || artifactHash == bytes32(0)) revert EmptyValue();
        if (
            chunkCount == 0 ||
            chunkCount > MAX_CHUNK_COUNT ||
            chunkIndex >= chunkCount ||
            data.length == 0 ||
            data.length > MAX_CHUNK_BYTES
        ) revert InvalidChunk();

        if (chunkPublished[artifactId][chunkIndex]) {
            return;
        }
        chunkPublished[artifactId][chunkIndex] = true;
        publishedChunks[artifactId] += 1;

        emit ArtifactChunk(artifactId, artifactHash, chunkIndex, chunkCount, data);
    }

    function submitTransaction(bytes calldata envelope)
        external
        returns (bytes32 logicalTransactionHash)
    {
        if (envelope.length == 0) revert EmptyValue();
        if (envelope.length > MAX_ENVELOPE_BYTES) revert PayloadTooLarge();

        logicalTransactionHash = keccak256(envelope);
        emit DosTransaction(logicalTransactionHash, msg.sender, envelope);
    }

    function anchorSnapshot(
        bytes32 snapshotHash,
        uint64 checkpointBlock,
        bytes32 checkpointBlockHash,
        uint32 stateSchema,
        uint32 vmVersion,
        string calldata contentUri
    ) external {
        if (snapshotHash == bytes32(0) || bytes(contentUri).length == 0) revert EmptyValue();
        if (bytes(contentUri).length > MAX_SNAPSHOT_URI_BYTES) revert PayloadTooLarge();
        if (checkpointBlock >= block.number) revert InvalidCheckpoint();

        bytes32 canonicalBlockHash = blockhash(uint256(checkpointBlock));
        if (canonicalBlockHash == bytes32(0) || canonicalBlockHash != checkpointBlockHash) {
            revert InvalidCheckpoint();
        }

        emit StateSnapshotAnchored(
            snapshotHash,
            checkpointBlock,
            checkpointBlockHash,
            stateSchema,
            vmVersion,
            contentUri
        );
    }
}
