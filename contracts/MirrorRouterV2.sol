// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MirrorRouterV2: allowance-based, swap-capable trade mirroring for OP Mainnet
/// @notice NOT DEPLOYED. Local security review findings were applied before the unsigned deploy artifact.
///         Users keep custody: tokens stay in the user's wallet and are pulled only via
///         ERC-20 allowance, only for the exact input amount of a keeper-triggered mirror
///         swap. Swap output is always sent to the user, never to the keeper or router.
/// @dev Keeps the MVP user-facing API unchanged:
///        setMirrorConfig(address,uint256,uint256,uint256) and pauseMirror(address).
///      Caps (maxPerTradeUsd / maxDailyUsd) are denominated in USDC units (1e6).
///      Every mirror swap must have native USDC on exactly one side (buy: USDC in,
///      sell: USDC out). The notional counted against caps is the USDC amountIn (buy)
///      or the USDC amount actually received (sell).
contract MirrorRouterV2 {
    // ---------------------------------------------------------------- types
    struct MirrorConfig {
        address alphaWallet;
        uint256 maxPerTradeUsd; // USDC 1e6
        uint256 maxDailyUsd; // USDC 1e6
        uint256 dailySpentUsd; // USDC 1e6
        uint256 lastSpendDay;
        uint256 userRatioBps; // 1000 = 10% (sizing done off-chain by keeper; caps enforced here)
        bool active;
    }

    enum DexKind {
        None,
        UniV3SwapRouter, // SwapRouter with deadline in the struct (0xE592...)
        UniV3SwapRouter02 // SwapRouter02 without deadline in the struct (0x68B3...)
    }

    struct SwapParams {
        address user;
        address alphaWallet;
        bytes32 alphaTxHash;
        address dex;
        address tokenIn;
        address tokenOut;
        uint24 fee; // Uniswap V3 pool fee tier
        uint256 amountIn;
        uint256 minAmountOut; // slippage protection, must be > 0
        uint256 deadline; // unix seconds
    }

    // ---------------------------------------------------------------- constants / immutables
    /// @dev Native USDC on OP Mainnet (chain 10).
    address public constant USDC = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    uint256 public constant MAX_DEADLINE_WINDOW = 30 minutes;

    // ---------------------------------------------------------------- state
    address public owner;
    address public pendingOwner;
    address public keeper;
    bool public paused; // global pause of keeper executions

    mapping(address => mapping(address => MirrorConfig)) public mirrors;
    mapping(address => DexKind) public dexKind;
    mapping(address => bool) public tokenAllowed;
    /// @dev user => alphaTxHash => executed (prevents replaying the same alpha trade)
    mapping(address => mapping(bytes32 => bool)) public executed;

    uint256 private _locked = 1;

    // ---------------------------------------------------------------- events
    event MirrorConfigured(address indexed user, address indexed alpha);
    event MirrorPaused(address indexed user, address indexed alpha);
    event MirrorUnpaused(address indexed user, address indexed alpha);
    event MirrorSwapExecuted(
        address indexed user,
        address indexed alpha,
        bytes32 indexed alphaTxHash,
        address dex,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 usdcNotional
    );
    event KeeperUpdated(address indexed keeper);
    event GlobalPauseUpdated(bool paused);
    event DexUpdated(address indexed dex, DexKind kind);
    event TokenAllowedUpdated(address indexed token, bool allowed);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    // ---------------------------------------------------------------- modifiers
    modifier onlyKeeper() {
        require(msg.sender == keeper, "not keeper");
        _;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier nonReentrant() {
        require(_locked == 1, "reentrant");
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(address _keeper, address[] memory _dexRouters, DexKind[] memory _dexKinds, address[] memory _tokens) {
        require(_keeper != address(0), "keeper=0");
        require(_dexRouters.length == _dexKinds.length, "dex len");
        owner = msg.sender;
        keeper = _keeper;
        emit KeeperUpdated(_keeper);
        for (uint256 i = 0; i < _dexRouters.length; i++) {
            _setDex(_dexRouters[i], _dexKinds[i]);
        }
        tokenAllowed[USDC] = true;
        emit TokenAllowedUpdated(USDC, true);
        for (uint256 i = 0; i < _tokens.length; i++) {
            require(_tokens[i] != address(0), "token=0");
            tokenAllowed[_tokens[i]] = true;
            emit TokenAllowedUpdated(_tokens[i], true);
        }
    }

    // ---------------------------------------------------------------- user API (unchanged selectors)
    function setMirrorConfig(
        address alphaWallet,
        uint256 maxPerTradeUsd,
        uint256 maxDailyUsd,
        uint256 userRatioBps
    ) external {
        require(alphaWallet != address(0), "alpha=0");
        require(maxPerTradeUsd > 0 && maxDailyUsd >= maxPerTradeUsd, "bad caps");
        require(userRatioBps > 0 && userRatioBps <= 10_000, "bad ratio");
        MirrorConfig storage cfg = mirrors[msg.sender][alphaWallet];
        uint256 today = block.timestamp / 1 days;
        // Preserve same-day spend so reconfigure cannot reset the daily cap.
        uint256 spent = cfg.lastSpendDay == today ? cfg.dailySpentUsd : 0;
        mirrors[msg.sender][alphaWallet] = MirrorConfig({
            alphaWallet: alphaWallet,
            maxPerTradeUsd: maxPerTradeUsd,
            maxDailyUsd: maxDailyUsd,
            dailySpentUsd: spent,
            lastSpendDay: today,
            userRatioBps: userRatioBps,
            active: true
        });
        emit MirrorConfigured(msg.sender, alphaWallet);
    }

    function pauseMirror(address alphaWallet) external {
        MirrorConfig storage cfg = mirrors[msg.sender][alphaWallet];
        require(cfg.alphaWallet != address(0), "no mirror");
        cfg.active = false;
        emit MirrorPaused(msg.sender, alphaWallet);
    }

    function unpauseMirror(address alphaWallet) external {
        MirrorConfig storage cfg = mirrors[msg.sender][alphaWallet];
        require(cfg.alphaWallet != address(0), "no mirror");
        cfg.active = true;
        emit MirrorUnpaused(msg.sender, alphaWallet);
    }

    // ---------------------------------------------------------------- keeper API
    /// @notice Execute one mirror swap for `user` through an allowlisted Uniswap V3 router.
    /// @dev Output tokens are delivered to `user`. Input tokens are pulled from `user`
    ///      using the user's allowance to this contract.
    function executeMirrorSwap(SwapParams calldata p)
        external
        onlyKeeper
        nonReentrant
        returns (uint256 amountOut)
    {
        require(!paused, "globally paused");
        require(p.deadline >= block.timestamp, "deadline passed");
        require(p.deadline <= block.timestamp + MAX_DEADLINE_WINDOW, "deadline too far");
        require(p.user != address(0), "user=0");
        require(p.alphaWallet != address(0), "alpha=0");
        require(p.alphaTxHash != bytes32(0), "hash=0");
        require(p.amountIn > 0, "amountIn=0");
        require(p.minAmountOut > 0, "minOut=0");
        require(p.tokenIn != p.tokenOut, "same token");
        require(tokenAllowed[p.tokenIn] && tokenAllowed[p.tokenOut], "token not allowed");
        DexKind kind = dexKind[p.dex];
        require(kind != DexKind.None, "dex not allowed");
        require(p.dex.code.length > 0, "dex has no code");
        require(!executed[p.user][p.alphaTxHash], "alpha tx replayed");

        MirrorConfig storage cfg = mirrors[p.user][p.alphaWallet];
        require(cfg.active, "mirror paused");

        bool buy = p.tokenIn == USDC;
        bool sell = p.tokenOut == USDC;
        require(buy || sell, "USDC must be one side");

        uint256 today = block.timestamp / 1 days;
        if (cfg.lastSpendDay != today) {
            cfg.lastSpendDay = today;
            cfg.dailySpentUsd = 0;
        }
        if (buy) {
            _chargeCaps(cfg, p.amountIn);
        }

        executed[p.user][p.alphaTxHash] = true;

        // Pull exact input from the user's wallet via allowance.
        uint256 routerInBefore = _balanceOf(p.tokenIn, address(this));
        _safeTransferFrom(p.tokenIn, p.user, address(this), p.amountIn);
        require(_balanceOf(p.tokenIn, address(this)) - routerInBefore == p.amountIn, "fee-on-transfer in");

        // Zero first so tokens that require a cleared allowance cannot stick.
        _safeApprove(p.tokenIn, p.dex, 0);
        _safeApprove(p.tokenIn, p.dex, p.amountIn);

        uint256 routerOutBefore = _balanceOf(p.tokenOut, address(this));
        uint256 userOutBefore = _balanceOf(p.tokenOut, p.user);
        _uniswapV3ExactInputSingle(kind, p);
        _safeApprove(p.tokenIn, p.dex, 0);

        amountOut = _balanceOf(p.tokenOut, p.user) - userOutBefore;
        require(amountOut >= p.minAmountOut, "slippage");

        // No input may be left stranded in the router; refund any remainder to the user.
        uint256 leftover = _balanceOf(p.tokenIn, address(this)) - routerInBefore;
        if (leftover > 0) {
            _safeTransfer(p.tokenIn, p.user, leftover);
        }
        require(_balanceOf(p.tokenOut, address(this)) == routerOutBefore, "output stuck");

        uint256 notional = buy ? p.amountIn : amountOut;
        if (!buy) {
            _chargeCaps(cfg, notional);
        }

        emit MirrorSwapExecuted(
            p.user, p.alphaWallet, p.alphaTxHash, p.dex, p.tokenIn, p.tokenOut, p.amountIn, amountOut, notional
        );
    }

    function _chargeCaps(MirrorConfig storage cfg, uint256 notional) private {
        require(notional <= cfg.maxPerTradeUsd, "per-trade cap");
        require(cfg.dailySpentUsd + notional <= cfg.maxDailyUsd, "daily cap");
        cfg.dailySpentUsd += notional;
    }

    function _uniswapV3ExactInputSingle(DexKind kind, SwapParams calldata p) private {
        bytes memory data;
        if (kind == DexKind.UniV3SwapRouter) {
            data = abi.encodeWithSelector(
                0x414bf389, // exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))
                p.tokenIn,
                p.tokenOut,
                p.fee,
                p.user, // recipient
                p.deadline,
                p.amountIn,
                p.minAmountOut,
                uint160(0)
            );
        } else {
            data = abi.encodeWithSelector(
                0x04e45aaf, // exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))
                p.tokenIn,
                p.tokenOut,
                p.fee,
                p.user, // recipient
                p.amountIn,
                p.minAmountOut,
                uint160(0)
            );
        }
        (bool ok, bytes memory ret) = p.dex.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    // ---------------------------------------------------------------- owner API
    function setKeeper(address _keeper) external onlyOwner {
        require(_keeper != address(0), "keeper=0");
        keeper = _keeper;
        emit KeeperUpdated(_keeper);
    }

    function setGlobalPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit GlobalPauseUpdated(_paused);
    }

    function setDex(address dex, DexKind kind) external onlyOwner {
        _setDex(dex, kind);
    }

    function setTokenAllowed(address token, bool allowed) external onlyOwner {
        require(token != USDC || allowed, "USDC required");
        tokenAllowed[token] = allowed;
        emit TokenAllowedUpdated(token, allowed);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "not pending owner");
        emit OwnershipTransferred(owner, pendingOwner);
        owner = pendingOwner;
        pendingOwner = address(0);
    }

    function _setDex(address dex, DexKind kind) private {
        require(dex != address(0) || kind == DexKind.None, "dex=0");
        require(kind == DexKind.None || kind == DexKind.UniV3SwapRouter || kind == DexKind.UniV3SwapRouter02, "bad kind");
        if (kind != DexKind.None) {
            require(dex.code.length > 0, "dex has no code");
        }
        dexKind[dex] = kind;
        emit DexUpdated(dex, kind);
    }

    // ---------------------------------------------------------------- ERC20 helpers (no return / false return tolerant)
    function _balanceOf(address token, address who) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        require(ok && ret.length >= 32, "balanceOf failed");
        return abi.decode(ret, (uint256));
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        _callOptionalReturn(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        _callOptionalReturn(token, abi.encodeWithSelector(0x23b872dd, from, to, amount));
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        _callOptionalReturn(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    function _callOptionalReturn(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok, "token call failed");
        require(ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))), "token op failed");
    }
}
