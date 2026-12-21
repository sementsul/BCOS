// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title NetworkManifest
 * @notice Versioned manifest of the BCOS network artifacts, anchored on the
 *         settlement chain.
 *
 * A node that wants to run the intended network needs a single commitment to
 * "which artifacts, in which versions". Without it, the settlement chain only
 * holds an unordered bag of artifact chunks, and a node cannot prove that it
 * has the intended network state or detect a missing or replaced artifact.
 *
 * The manifest lists the artifacts with their content digests, the DOS base
 * image commitment, the state schema, the VM version and the protocol
 * version. It is append-only: a new manifest supersedes the previous one, and
 * the history stays available for audit.
 */
contract NetworkManifest {
    struct Artifact {
        bytes32 artifactId;
        bytes32 artifactHash;
        uint32 chunkCount;
        uint64 sizeBytes;
    }

    struct Manifest {
        uint64 version;
        bytes32 stateSchema;
        uint32 vmVersion;
        bytes32 dosImageCommitment;
        uint64 publishedAtBlock;
        address publisher;
        bool superseded;
        // The copyright and permission notice that must travel with the
        // published artifacts, for example the MIT notice.
        string licenseNotice;
    }

    uint256 public constant MAX_ARTIFACTS = 4096;
    uint256 public constant MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

    error EmptyValue();
    error TooManyArtifacts();
    error PayloadTooLarge();
    error UnknownVersion();
    error VersionAlreadyPublished();
    error NotPublisher();
    error InvalidPublisher();
    error NotPendingPublisher();
    error SamePublisher();

    event ManifestPublished(
        uint64 indexed version,
        bytes32 indexed stateSchema,
        uint32 vmVersion,
        bytes32 dosImageCommitment,
        address publisher,
        uint256 artifactCount
    );
    event ManifestLicenseNotice(uint64 indexed version, string licenseNotice);
    event ManifestSuperseded(uint64 indexed version, uint64 indexed supersededBy);
    event PublisherChanged(address indexed previous, address indexed current);
    event PublisherChangeStarted(address indexed previous, address indexed candidate);

    /// @notice The account that has been offered the publisher role.
    address public pendingPublisher;

    modifier onlyPublisher() {
        if (msg.sender != publisher) revert NotPublisher();
        _;
    }

    uint64 public latestVersion;
    bool public hasManifest;
    address public publisher;

    mapping(uint64 => Manifest) private manifests;
    mapping(uint64 => Artifact[]) private artifactsOf;
    mapping(uint64 => mapping(bytes32 => bool)) private artifactKnown;

    /**
     * @notice Returns a published manifest version.
     * @dev The stored records are readable so that a node can learn which
     *      artifacts belong to the network without scanning the event log,
     *      which the public endpoints rate limit.
     */
    function manifestOf(uint64 version) external view returns (Manifest memory) {
        Manifest storage stored = manifests[version];
        if (stored.publishedAtBlock == 0) revert UnknownVersion();
        return stored;
    }

    /// @notice Returns the artifacts of a published manifest version.
    function artifactsFor(uint64 version) external view returns (Artifact[] memory) {
        if (manifests[version].publishedAtBlock == 0) revert UnknownVersion();
        return artifactsOf[version];
    }

    /// @notice Returns the licence notice of a published manifest version.
    function licenseNoticeOf(uint64 version) external view returns (string memory) {
        if (manifests[version].publishedAtBlock == 0) revert UnknownVersion();
        return manifests[version].licenseNotice;
    }

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert InvalidPublisher();
        publisher = publisher_;
    }

    /**
     * @notice Offers the publisher role to another account.
     * @dev The handover takes two steps, so that a mistyped address cannot
     *      lock the network out of its own manifest. In production the new
     *      publisher is a multisig.
     */
    function setPublisher(address publisher_) external onlyPublisher {
        if (publisher_ == address(0)) revert InvalidPublisher();
        if (publisher_ == publisher) revert SamePublisher();
        pendingPublisher = publisher_;
        emit PublisherChangeStarted(publisher, publisher_);
    }

    /**
     * @notice Accepts the publisher role that was offered.
     */
    function acceptPublisher() external {
        if (msg.sender != pendingPublisher) revert NotPendingPublisher();
        address previous = publisher;
        publisher = pendingPublisher;
        pendingPublisher = address(0);
        emit PublisherChanged(previous, publisher);
    }

    /**
     * @notice Publishes a new manifest version.
     * @param version Monotonic version number.
     * @param stateSchema Commitment of the canonical state schema.
     * @param vmVersion Version of the DOS runtime semantics.
     * @param dosImageCommitment Commitment of the DOS base image.
     * @param licenseNotice The copyright and permission notice that covers the
     *        published artifacts. It is stored on chain so that every copy of
     *        the artifact carries the notice, as the license requires.
     * @param artifacts The artifacts that make up this network version.
     */
    function publishManifest(
        uint64 version,
        bytes32 stateSchema,
        uint32 vmVersion,
        bytes32 dosImageCommitment,
        string calldata licenseNotice,
        Artifact[] calldata artifacts
    ) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (version == 0) revert EmptyValue();
        if (stateSchema == bytes32(0) || dosImageCommitment == bytes32(0)) revert EmptyValue();
        if (manifests[version].publishedAtBlock != 0) revert VersionAlreadyPublished();
        if (hasManifest && version <= latestVersion) revert VersionAlreadyPublished();
        if (artifacts.length == 0 || artifacts.length > MAX_ARTIFACTS) revert TooManyArtifacts();

        uint256 sizeBytes = 0;
        for (uint256 index = 0; index < artifacts.length; index += 1) {
            Artifact calldata artifact = artifacts[index];
            if (artifact.artifactId == bytes32(0) || artifact.artifactHash == bytes32(0)) {
                revert EmptyValue();
            }
            if (artifact.chunkCount == 0) revert EmptyValue();
            sizeBytes += artifact.sizeBytes;
            if (sizeBytes > MAX_MANIFEST_BYTES) revert PayloadTooLarge();
        }

        if (hasManifest) {
            manifests[latestVersion].superseded = true;
            emit ManifestSuperseded(latestVersion, version);
        }

        for (uint256 index = 0; index < artifacts.length; index += 1) {
            artifactsOf[version].push(artifacts[index]);
            artifactKnown[version][artifacts[index].artifactId] = true;
        }

        manifests[version] = Manifest({
            version: version,
            stateSchema: stateSchema,
            vmVersion: vmVersion,
            dosImageCommitment: dosImageCommitment,
            publishedAtBlock: uint64(block.number),
            publisher: msg.sender,
            superseded: false,
            licenseNotice: licenseNotice
        });

        latestVersion = version;
        hasManifest = true;
        emit ManifestLicenseNotice(version, licenseNotice);
        emit ManifestPublished(
            version,
            stateSchema,
            vmVersion,
            dosImageCommitment,
            msg.sender,
            artifacts.length
        );
    }

    /**
     * @notice Returns the manifest header of a version.
     */
    function getManifest(uint64 version) external view returns (Manifest memory) {
        Manifest storage manifest = manifests[version];
        if (manifest.publishedAtBlock == 0) revert UnknownVersion();
        return manifest;
    }

    /**
     * @notice Returns the artifacts of a manifest version.
     */
    function getArtifacts(uint64 version) external view returns (Artifact[] memory) {
        if (manifests[version].publishedAtBlock == 0) revert UnknownVersion();
        return artifactsOf[version];
    }

    /**
     * @notice Returns whether an artifact belongs to a manifest version.
     */
    function hasArtifact(uint64 version, bytes32 artifactId) external view returns (bool) {
        return artifactKnown[version][artifactId];
    }
}
