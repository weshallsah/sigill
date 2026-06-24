// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title ConfidentialERC20
/// @notice Minimal confidential wrapper over a plaintext ERC20. Balances and
///         allowances are FHE-encrypted `euint64` handles. Insufficient-fund
///         operations fail silently (transfer 0) to avoid leaking balances
///         through reverts — the same semantics as OpenZeppelin/Zama's
///         ConfidentialFungibleToken (ERC-7984).
/// @dev Ported from Zama CoFHE to Zama FHEVM. Encrypted inputs arrive as
///      `externalEuint64 + bytes inputProof` (Zama) instead of `InEuint64`
///      (Zama); `FHE.fromExternal` replaces `FHE.asEuint64(InEuint64)`. The
///      ACL model (`allow`/`allowThis`/`allowTransient`) is identical.
contract ConfidentialERC20 is ZamaEthereumConfig {
    using SafeERC20 for IERC20;

    IERC20 public immutable underlying;
    /// @notice Trusted address permitted to finalise pending unwraps by
    ///         submitting the decrypted plaintext. The unwrapper holds
    ///         `FHE.allow(debit, unwrapper)` and produces plaintexts off-chain
    ///         via the Zama relayer SDK `userDecrypt`. (An on-chain decryption
    ///         oracle path is possible but kept off-chain to preserve the
    ///         original architecture.)
    address public immutable unwrapper;
    string public name;
    string public symbol;
    uint8 public immutable decimals;

    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => euint64)) private _allowances;

    struct PendingUnwrap {
        address recipient;
        euint64 encAmount;
        bool claimed;
    }
    mapping(uint256 => PendingUnwrap) public pendingUnwraps;
    uint256 public nextUnwrapId;

    event Wrap(address indexed from, uint256 amount);
    event UnwrapRequested(uint256 indexed unwrapId, address indexed from, uint256 encAmountHandle);
    event UnwrapClaimed(uint256 indexed unwrapId, address indexed to, uint256 amount);
    event Transfer(address indexed from, address indexed to);
    event Approval(address indexed owner, address indexed spender);

    constructor(IERC20 _underlying, address _unwrapper, string memory _name, string memory _symbol) {
        require(_unwrapper != address(0), "unwrapper=0");
        underlying = _underlying;
        unwrapper = _unwrapper;
        name = _name;
        symbol = _symbol;
        // Mirror the underlying token's decimals so 1:1 wrapping is intuitive.
        try IERC20Metadata(address(_underlying)).decimals() returns (uint8 d) {
            decimals = d;
        } catch {
            decimals = 18;
        }
    }

    function balanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function allowance(address owner, address spender) external view returns (euint64) {
        return _allowances[owner][spender];
    }

    /// @notice Lock `amount` of underlying and mint the same encrypted balance.
    ///         The wrap amount is plaintext (it came from a public ERC20), so
    ///         wrapping itself is observable. Privacy kicks in once you transfer.
    function wrap(uint64 amount) external {
        underlying.safeTransferFrom(msg.sender, address(this), amount);
        euint64 delta = FHE.asEuint64(amount);
        FHE.allowThis(delta);
        _credit(msg.sender, delta);
        emit Wrap(msg.sender, amount);
    }

    /// @notice Request an unwrap. Debits the encrypted balance immediately
    ///         (clamped to balance) and grants the trusted unwrapper decrypt
    ///         permission on the debit handle. The unwrapper unseals the
    ///         handle off-chain and finalises via `claimUnwrap(id, plain)`.
    function requestUnwrap(externalEuint64 encAmount, bytes calldata inputProof) external returns (uint256 unwrapId) {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 debit = _clampToBalance(msg.sender, amount);

        _debit(msg.sender, debit);

        // ACL so the contract + recipient + unwrapper can all reference the
        // debit handle. The unwrapper uses its ACL to call `userDecrypt`
        // and get the plaintext; nobody else can read the value.
        FHE.allowThis(debit);
        FHE.allow(debit, msg.sender);
        FHE.allow(debit, unwrapper);

        unwrapId = nextUnwrapId++;
        pendingUnwraps[unwrapId] = PendingUnwrap({recipient: msg.sender, encAmount: debit, claimed: false});
        // Emit the raw handle so off-chain listeners can unseal without a
        // second read against `pendingUnwraps`.
        emit UnwrapRequested(unwrapId, msg.sender, uint256(euint64.unwrap(debit)));
    }

    /// @notice Finalise an unwrap. Either the trusted `unwrapper` or the
    ///         original `recipient` may submit `plain`. Both paths are
    ///         trusted to unseal the debit handle off-chain via the Zama
    ///         relayer SDK and pass the honest value; the recipient has ACL via
    ///         `FHE.allow(debit, msg.sender)` set in `requestUnwrap`.
    function claimUnwrap(uint256 unwrapId, uint64 plain) external {
        PendingUnwrap storage p = pendingUnwraps[unwrapId];
        require(p.recipient != address(0), "unknown unwrap");
        require(!p.claimed, "already claimed");
        require(msg.sender == unwrapper || msg.sender == p.recipient, "Not authorised");

        p.claimed = true;
        if (plain > 0) {
            underlying.safeTransfer(p.recipient, plain);
        }
        emit UnwrapClaimed(unwrapId, p.recipient, plain);
    }

    /// @notice Transfer an encrypted amount. Silently clamps to sender balance.
    function transfer(address to, externalEuint64 encAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred)
    {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        transferred = _move(msg.sender, to, amount);
        // Caller wants to know the outcome.
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    /// @notice Contract-to-contract variant: transfer an existing encrypted handle.
    ///         Caller must hold the handle and have granted this contract transient ACL.
    ///         Clamps to sender's confidential balance like `transfer`.
    function transferEncrypted(address to, euint64 amount) external returns (euint64 transferred) {
        transferred = _move(msg.sender, to, amount);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);
    }

    /// @notice Pull the spender's entire allowance from `from` to `to`. No fresh
    ///         encrypted input is required — the allowance handle (set by `from`
    ///         in a prior `approve` call) is consumed directly. This is the right
    ///         primitive when an escrow contract (caller) needs to pull funds
    ///         without re-encrypting: the buyer's `approve` already binds the
    ///         amount to them, and this call leaves the allowance at zero to
    ///         prevent replay.
    function transferFromAllowance(address from, address to) external returns (euint64 transferred) {
        euint64 allowed = _allowances[from][msg.sender];
        transferred = _move(from, to, allowed);

        // Allowance := allowance - transferred (goes to 0 on a full pull,
        // stays positive only if balance was insufficient).
        euint64 newAllowance = FHE.sub(allowed, transferred);
        _allowances[from][msg.sender] = newAllowance;
        FHE.allowThis(newAllowance);
        FHE.allow(newAllowance, from);
        FHE.allow(newAllowance, msg.sender);

        FHE.allow(transferred, from);
        FHE.allow(transferred, to);
        FHE.allow(transferred, msg.sender);
    }

    /// @notice EOA-facing approve: caller signs an encrypted input (via the Zama
    ///         relayer SDK) for the amount they want to authorize. `FHE.fromExternal`
    ///         mints a fresh handle owned by the caller, so subsequent `FHE.allow*`
    ///         calls succeed.
    function approve(address spender, externalEuint64 encAmount, bytes calldata inputProof)
        external
        returns (euint64)
    {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        _approve(msg.sender, spender, amount);
        return amount;
    }

    /// @notice Contract-facing approve: caller passes an existing `euint64`
    ///         handle that it already has manage rights on. Useful when an
    ///         escrow contract holds its own funds and wants to authorize a
    ///         spender without round-tripping through the SDK.
    function approve(address spender, euint64 amount) external returns (euint64) {
        _approve(msg.sender, spender, amount);
        return amount;
    }

    function _approve(address owner, address spender, euint64 amount) internal {
        _allowances[owner][spender] = amount;
        FHE.allowThis(amount);
        FHE.allow(amount, owner);
        FHE.allow(amount, spender);
        emit Approval(owner, spender);
    }

    /// @notice Spender pulls from `from`. Silently clamps to min(amount, allowance, balance).
    function transferFrom(address from, address to, externalEuint64 encAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred)
    {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 allowed = _allowances[from][msg.sender];

        // Clamp by allowance first.
        ebool allowOk = FHE.ge(allowed, amount);
        euint64 maxByAllow = FHE.select(allowOk, amount, FHE.asEuint64(0));

        transferred = _move(from, to, maxByAllow);

        // Decrement allowance by what actually moved.
        euint64 newAllowance = FHE.sub(allowed, transferred);
        _allowances[from][msg.sender] = newAllowance;
        FHE.allowThis(newAllowance);
        FHE.allow(newAllowance, from);
        FHE.allow(newAllowance, msg.sender);

        FHE.allow(transferred, from);
        FHE.allow(transferred, to);
        FHE.allow(transferred, msg.sender);
    }

    // ───── internals ─────────────────────────────────────────────────────

    function _move(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        require(to != address(0), "to=0");
        transferred = _clampToBalance(from, amount);
        _debit(from, transferred);
        _credit(to, transferred);
        FHE.allowThis(transferred);
        emit Transfer(from, to);
    }

    function _clampToBalance(address owner, euint64 amount) internal returns (euint64) {
        euint64 bal = _balances[owner];
        ebool ok = FHE.ge(bal, amount);
        return FHE.select(ok, amount, FHE.asEuint64(0));
    }

    function _debit(address owner, euint64 amount) internal {
        euint64 next = FHE.sub(_balances[owner], amount);
        _balances[owner] = next;
        FHE.allowThis(next);
        FHE.allow(next, owner);
    }

    function _credit(address owner, euint64 amount) internal {
        euint64 next = FHE.add(_balances[owner], amount);
        _balances[owner] = next;
        FHE.allowThis(next);
        FHE.allow(next, owner);
    }
}

interface IERC20Metadata is IERC20 {
    function decimals() external view returns (uint8);
}
