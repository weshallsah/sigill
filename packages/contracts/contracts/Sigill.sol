// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, euint128, externalEuint64, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Observer} from "./Observer.sol";

contract Sigill is Observer {
    mapping(address => uint256[]) private myOrder;

    uint256 public constant MIN_BOND = 0.01 ether;

    constructor(IERC7984 _cUSDC) {
        cUSDC = _cUSDC;
        admin = msg.sender;
    }

    function quoteOrder(
        externalEuint64 encProductId,
        address observerAddress,
        externalEuint64 encAmount,
        bytes calldata inputProof
    ) external returns (uint256 pendingId) {
        return _quoteOrder(encProductId, observerAddress, encAmount, inputProof);
    }

    function confirmOrder(uint256 pendingId) external {
        myOrder[msg.sender].push(_confirmOrder(msg.sender, pendingId));
    }

    function fulfillOrder(uint256 orderId, externalEuint128 encAesKey, bytes calldata inputProof, string calldata ipfsCid)
        external
    {
        _fulfillOrder(orderId, encAesKey, inputProof, ipfsCid);
    }

    function rejectOrder(uint256 orderId, string calldata reason) external {
        _rejectOrder(orderId, reason);
    }

    function refund(uint256 orderId) external {
        _refund(orderId);
    }

    function pickNextOrder()
        external
        returns (
            address buyer,
            address observer,
            euint64 encProductId,
            euint64 encPaid,
            euint128 encAesKey,
            string memory ipfsCid,
            uint256 deadline,
            Status status
        )
    {
        return _pickNextOrder();
    }

    function observersQueue(address observer) external view returns (uint256) {
        return _observerQueue(observer);
    }
}
