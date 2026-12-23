// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MirrorRouterV2: allowance-based, swap-capable trade mirroring for Arbitrum One (chain 42161)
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
/// @dev Uniswap V3 pool, minimal interface used for the TWAP reference price.
interface IUniswapV3PoolMinimal {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128);
}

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
    /// @dev Native USDC on Arbitrum One (chain 42161).
    address public constant USDC = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    uint256 public constant MAX_DEADLINE_WINDOW = 30 minutes;

    /// @dev Uniswap V3 factory on Arbitrum One (chain 42161).
    address public constant UNISWAP_V3_FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;
    /// @dev Reference pools for the USDC/WETH TWAP (both have long observation history).
    address public constant REF_POOL_500 = 0xC6962004f452bE9203591991D15f6b388e09E8D0;
    address public constant REF_POOL_3000 = 0xc473e2aEE3441BF9240Be85eb122aBB059A3B57c;
    uint32 public constant TWAP_WINDOW = 30 minutes;
    uint256 public constant BPS = 10_000;
    uint256 public constant DEFAULT_SLIPPAGE_BPS = 100; // 1%, same as the keeper's off-chain setting
    uint256 public constant MAX_SLIPPAGE_BPS = 500; // owner cannot loosen beyond 5%
    /// @dev Max disagreement between the two USDC/WETH 30-minute TWAP reference pools.
    uint256 public constant MAX_SPOT_TWAP_DEVIATION_BPS = 300;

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

    /// @dev AUDIT FIX: global max slippage (bps) versus the on-chain reference price. 0 => default.
    uint256 public maxSlippageBps;
    /// @dev AUDIT FIX: reference Chainlink feed (8 decimals, USD per whole token) for allowlisted tokens.
    mapping(address => address) public priceFeed;
    /// @dev AUDIT FIX: token decimals cached when a feed is set.
    mapping(address => uint8) public feedDecimals;
    mapping(address => uint256) public maxFeedAge; // seconds
    /// @dev AUDIT FIX: optional user slippage (bps), stored as value+1; 0 = not set. Can only tighten.
    mapping(address => uint256) public userSlippageBpsPlusOne;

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
    event MaxSlippageUpdated(uint256 bps);
    event PriceFeedUpdated(address indexed token, address indexed feed, uint256 maxAge);
    event UserSlippageUpdated(address indexed user, uint256 bps);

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

    /// @notice User sets a personal max shortfall (bps) versus the on-chain reference price.
    ///         It can only tighten the owner/default limit, never loosen it.
    function setUserSlippageBps(uint256 bps) external {
        uint256 cap = maxSlippageBps == 0 ? DEFAULT_SLIPPAGE_BPS : maxSlippageBps;
        require(bps > 0 && bps <= cap, "bad slippage");
        userSlippageBpsPlusOne[msg.sender] = bps + 1;
        emit UserSlippageUpdated(msg.sender, bps);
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

        // AUDIT FIX: compute the on-chain minimum output from a manipulation-resistant reference
        // price. The keeper's minAmountOut can only tighten this floor, never loosen it.
        uint256 refOut = _referenceOut(p.tokenIn, p.tokenOut, p.amountIn);
        uint256 slip = maxSlippageBps == 0 ? DEFAULT_SLIPPAGE_BPS : maxSlippageBps;
        uint256 userSlipPlusOne = userSlippageBpsPlusOne[p.user];
        if (userSlipPlusOne != 0 && userSlipPlusOne - 1 < slip) {
            slip = userSlipPlusOne - 1;
        }
        uint256 floorOut = (refOut * (BPS - slip)) / BPS;
        require(floorOut > 0, "floor=0");

        // Pull exact input from the user's wallet via allowance.
        uint256 routerInBefore = _balanceOf(p.tokenIn, address(this));
        _safeTransferFrom(p.tokenIn, p.user, address(this), p.amountIn);
        require(_balanceOf(p.tokenIn, address(this)) - routerInBefore == p.amountIn, "fee-on-transfer in");

        // Zero first so tokens that require a cleared allowance cannot stick.
        _safeApprove(p.tokenIn, p.dex, 0);
        _safeApprove(p.tokenIn, p.dex, p.amountIn);

        uint256 routerOutBefore = _balanceOf(p.tokenOut, address(this));
        uint256 userOutBefore = _balanceOf(p.tokenOut, p.user);
        uint256 dexMinOut = p.minAmountOut > floorOut ? p.minAmountOut : floorOut;
        _uniswapV3ExactInputSingle(kind, p, dexMinOut);
        _safeApprove(p.tokenIn, p.dex, 0);

        amountOut = _balanceOf(p.tokenOut, p.user) - userOutBefore;
        require(amountOut >= p.minAmountOut, "slippage");
        require(amountOut >= floorOut, "below price floor");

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

    function _uniswapV3ExactInputSingle(DexKind kind, SwapParams calldata p, uint256 minAmountOut) private {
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
                minAmountOut,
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
                minAmountOut,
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


    // ---------------------------------------------------------------- price floor (AUDIT FIX)
    /// @dev Reference output for amountIn using a 30-minute Uniswap V3 TWAP for WETH/USDC and
    ///      Chainlink USD feeds for other tokens. Reverts if no reference is available (fail closed).
    function _referenceOut(address tokenIn, address tokenOut, uint256 amountIn) internal view returns (uint256) {
        // Value the input at the high end of its range and the output at the low end,
        // so the floor stays strict for both buys and sells.
        uint256 vIn = _usdValue18(tokenIn, amountIn, true);
        return _fromUsd18(tokenOut, vIn, false);
    }

    function _usdValue18(address token, uint256 amount, bool high) internal view returns (uint256) {
        if (token == USDC) return amount * 1e12; // USDC 6 decimals -> 18
        (uint256 price8, uint8 dec) = _usdPrice8(token, high);
        require(dec <= 18, "token decimals");
        return (amount * price8 * 1e10) / (10 ** dec);
    }

    function _fromUsd18(address token, uint256 usd18, bool high) internal view returns (uint256) {
        if (token == USDC) return usd18 / 1e12;
        (uint256 price8, uint8 dec) = _usdPrice8(token, high);
        require(dec <= 18, "token decimals");
        return (usd18 * (10 ** dec)) / (price8 * 1e10);
    }

    /// @return price8 USD price with 8 decimals; dec token decimals
    function _usdPrice8(address token, bool high) internal view returns (uint256 price8, uint8 dec) {
        if (token == WETH) {
            (uint256 lo, uint256 hi) = _wethUsd8Range();
            return (high ? hi : lo, 18);
        }
        address feed = priceFeed[token];
        require(feed != address(0), "no price reference");
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeWithSelector(0xfeaf968c)); // latestRoundData()
        require(ok && ret.length >= 160, "feed failed");
        (uint80 roundId, int256 answer, , uint256 updatedAt, uint80 answeredInRound) =
            abi.decode(ret, (uint80, int256, uint256, uint256, uint80));
        require(answer > 0, "bad feed price");
        require(answeredInRound >= roundId, "incomplete feed round");
        require(updatedAt != 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxFeedAge[token], "stale feed");
        (bool ok2, bytes memory ret2) = feed.staticcall(abi.encodeWithSelector(0x313ce567));
        require(ok2 && ret2.length >= 32 && abi.decode(ret2, (uint8)) == 8, "feed decimals");
        return (uint256(answer), feedDecimals[token]);
    }

    address internal constant WETH = 0x82aF49447D8a07e3bd95BD0d56f35241523fBab1;

    /// @dev WETH USD prices from the 30-minute TWAP of the two USDC/WETH reference pools.
    ///      Requires the pools to agree within MAX_SPOT_TWAP_DEVIATION_BPS.
    function _wethUsd8Range() internal view returns (uint256 lo, uint256 hi) {
        uint256 p500 = _poolTwapWethUsd8(REF_POOL_500);
        uint256 p3000 = _poolTwapWethUsd8(REF_POOL_3000);
        hi = p500 > p3000 ? p500 : p3000;
        lo = p500 > p3000 ? p3000 : p500;
        require(hi > 0 && (hi - lo) * BPS <= hi * MAX_SPOT_TWAP_DEVIATION_BPS, "reference pools disagree");
    }

    function _poolTwapWethUsd8(address pool) internal view returns (uint256) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = TWAP_WINDOW;
        ago[1] = 0;
        (int56[] memory cum, ) = IUniswapV3PoolMinimal(pool).observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 w = int56(uint56(TWAP_WINDOW));
        int24 tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) tick--;
        uint160 sqrtP = _getSqrtRatioAtTick(tick);
        // token0 = WETH (18), token1 = USDC (6) on both reference pools; both sides verified here.
        require(IUniswapV3PoolMinimal(pool).token0() == WETH, "ref pool token0");
        require(IUniswapV3PoolMinimal(pool).token1() == USDC, "ref pool token1");
        // price = token1/token0 = sqrtP^2 / 2^192 (USDC_raw per WETH_raw)
        // USD per WETH = (USDC_raw / 1e6) / (WETH_raw / 1e18) = 1e12 * (USDC_raw / WETH_raw)
        // price8 = 1e8 * USD_per_WETH = 1e20 * USDC_raw / WETH_raw = 1e20 * sp^2 / 2^192
        uint256 sp = uint256(sqrtP);
        require(sp > 0, "sqrt price");
        // 512-bit mulDiv preserves full precision; sp*sp overflows only for tick >= 443636 (ETH >= 1.84e31 USD).
        return _mulDiv(1e20, sp * sp, uint256(1) << 192);
    }

    /// @dev Full-precision mulDiv. Reverts on overflow or division by zero.
    function _mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            require(denominator > prod1, "mulDiv overflow");
            if (prod1 == 0) {
                return prod0 / denominator;
            }
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, denominator)
            }
            assembly {
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }

    /// @dev Uniswap V3 TickMath.getSqrtRatioAtTick (MIT).
    function _getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        unchecked {
            uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
            require(absTick <= 887272, "tick range");
            uint256 ratio = absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;
            if (tick > 0) ratio = type(uint256).max / ratio;
            sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
        }
    }

    // ---------------------------------------------------------------- owner API
    function setKeeper(address _keeper) external onlyOwner {
        require(_keeper != address(0), "keeper=0");
        keeper = _keeper;
        emit KeeperUpdated(_keeper);
    }

    /// @notice Owner sets the maximum execution shortfall versus the on-chain reference price.
    function setMaxSlippageBps(uint256 bps) external onlyOwner {
        require(bps > 0 && bps <= MAX_SLIPPAGE_BPS, "bad slippage");
        maxSlippageBps = bps;
        emit MaxSlippageUpdated(bps);
    }

    /// @notice Owner registers a Chainlink USD feed for a non-WETH token (e.g. OP).
    function setPriceFeed(address token, address feed, uint256 maxAge) external onlyOwner {
        if (feed != address(0)) {
            require(feed.code.length > 0, "feed has no code");
            require(maxAge >= 60, "maxAge too small");
            (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x313ce567));
            require(ok && ret.length >= 32, "decimals failed");
            uint8 dec = abi.decode(ret, (uint8));
            require(dec <= 18, "token decimals");
            feedDecimals[token] = dec;
        }
        priceFeed[token] = feed;
        maxFeedAge[token] = maxAge;
        emit PriceFeedUpdated(token, feed, maxAge);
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
