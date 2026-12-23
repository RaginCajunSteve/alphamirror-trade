// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/// @title MirrorRouter — allowance-based trade mirroring
/// @notice Users retain custody in their EOA. Keeper executes scaled swaps when alpha wallets move.
contract MirrorRouter {
    address public keeper;
    address public owner;

    struct MirrorConfig {
        address alphaWallet;
        uint256 maxPerTradeUsd; // 1e6 decimals assumed off-chain
        uint256 maxDailyUsd;
        uint256 dailySpentUsd;
        uint256 lastSpendDay;
        uint256 userRatioBps; // 1000 = 10%
        bool active;
    }

    mapping(address => mapping(address => MirrorConfig)) public mirrors;

    event MirrorConfigured(address indexed user, address indexed alpha);
    event MirrorPaused(address indexed user, address indexed alpha);
    event MirrorExecuted(address indexed user, address indexed alpha, bytes32 alphaTxHash);

    modifier onlyKeeper() {
        require(msg.sender == keeper, "not keeper");
        _;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    address public immutable usdc;
    mapping(address => bool) public allowedSwapTargets;
    mapping(bytes32 => bool) public executedSignals;
    bool private entered;

    event SwapTargetAllowed(address indexed target, bool allowed);
    event MirrorUnpaused(address indexed user, address indexed alpha);
    event MirrorSwapExecuted(address indexed user, address indexed alpha, bytes32 indexed alphaTxHash,
        address buyToken, uint256 sellAmountUsdc, uint256 buyAmount);

    modifier nonReentrant() {
        require(!entered, "reentrant");
        entered = true;
        _;
        entered = false;
    }

    constructor(address _keeper, address _usdc, address _initialSwapTarget) {
        require(_usdc != address(0), "invalid USDC");
        usdc = _usdc;
        if (_initialSwapTarget != address(0)) allowedSwapTargets[_initialSwapTarget] = true;
        owner = msg.sender;
        keeper = _keeper;
    }

    function setKeeper(address _keeper) external onlyOwner {
        keeper = _keeper;
    }

    function setMirrorConfig(
        address alphaWallet,
        uint256 maxPerTradeUsd,
        uint256 maxDailyUsd,
        uint256 userRatioBps
    ) external {
        mirrors[msg.sender][alphaWallet] = MirrorConfig({
            alphaWallet: alphaWallet,
            maxPerTradeUsd: maxPerTradeUsd,
            maxDailyUsd: maxDailyUsd,
            dailySpentUsd: 0,
            lastSpendDay: block.timestamp / 1 days,
            userRatioBps: userRatioBps,
            active: true
        });
        emit MirrorConfigured(msg.sender, alphaWallet);
    }

    function pauseMirror(address alphaWallet) external {
        mirrors[msg.sender][alphaWallet].active = false;
        emit MirrorPaused(msg.sender, alphaWallet);
    }

    function supportsSwapExecution() external pure returns (bool) {
        return true;
    }

    function setAllowedSwapTarget(address target, bool allowed) external onlyOwner {
        allowedSwapTargets[target] = allowed;
        emit SwapTargetAllowed(target, allowed);
    }

    function unpauseMirror(address alphaWallet) external {
        mirrors[msg.sender][alphaWallet].active = true;
        emit MirrorUnpaused(msg.sender, alphaWallet);
    }

    function safeTokenCall(address token, bytes memory data) private {
        (bool ok, bytes memory result) = token.call(data);
        require(ok && (result.length == 0 || abi.decode(result, (bool))), "token call failed");
    }

    function executeMirrorSwap(
        address user, address alphaWallet, bytes32 alphaTxHash, address buyToken,
        uint256 sellAmountUsdc, uint256 minBuyAmount, address swapTarget, bytes calldata swapData
    ) external onlyKeeper nonReentrant returns (uint256 buyAmount) {
        MirrorConfig storage cfg = mirrors[user][alphaWallet];
        require(cfg.active, "mirror paused");
        require(sellAmountUsdc > 0 && sellAmountUsdc <= cfg.maxPerTradeUsd, "trade cap");
        uint256 today = block.timestamp / 1 days;
        if (today != cfg.lastSpendDay) {
            cfg.dailySpentUsd = 0;
            cfg.lastSpendDay = today;
        }
        cfg.dailySpentUsd += sellAmountUsdc;
        require(cfg.dailySpentUsd <= cfg.maxDailyUsd, "daily cap");
        require(allowedSwapTargets[swapTarget], "target denied");
        require(buyToken != address(0) && buyToken != usdc, "invalid buy token");
        require(minBuyAmount > 0, "zero minimum");
        bytes32 signal = keccak256(abi.encode(user, alphaWallet, alphaTxHash));
        require(!executedSignals[signal], "replay");
        executedSignals[signal] = true;

        uint256 beforeUsdc = IERC20(usdc).balanceOf(address(this));
        uint256 beforeBuy = IERC20(buyToken).balanceOf(address(this));
        safeTokenCall(usdc, abi.encodeCall(IERC20.transferFrom, (user, address(this), sellAmountUsdc)));
        require(IERC20(usdc).balanceOf(address(this)) == beforeUsdc + sellAmountUsdc, "short pull");
        safeTokenCall(usdc, abi.encodeCall(IERC20.approve, (swapTarget, sellAmountUsdc)));
        (bool ok,) = swapTarget.call(swapData);
        require(ok, "swap failed");
        safeTokenCall(usdc, abi.encodeCall(IERC20.approve, (swapTarget, 0)));

        buyAmount = IERC20(buyToken).balanceOf(address(this)) - beforeBuy;
        require(buyAmount >= minBuyAmount, "insufficient output");
        safeTokenCall(buyToken, abi.encodeCall(IERC20.transfer, (user, buyAmount)));
        uint256 refund = IERC20(usdc).balanceOf(address(this)) - beforeUsdc;
        if (refund > 0) safeTokenCall(usdc, abi.encodeCall(IERC20.transfer, (user, refund)));
        emit MirrorSwapExecuted(user, alphaWallet, alphaTxHash, buyToken, sellAmountUsdc, buyAmount);
    }

    /// @dev Legacy record-only path.
    function executeMirror(
        address user,
        address alphaWallet,
        bytes32 alphaTxHash
    ) external onlyKeeper {
        MirrorConfig storage cfg = mirrors[user][alphaWallet];
        require(cfg.active, "mirror paused");
        emit MirrorExecuted(user, alphaWallet, alphaTxHash);
    }
}
