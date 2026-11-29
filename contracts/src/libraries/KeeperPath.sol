// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IOilskinAccount} from "../interfaces/IOilskinAccount.sol";

/// @title KeeperPath — whether an account's keeper is driving the current call.
/// @notice The same question `StrategyRouter._onKeeperPath` asks: the account's `keeperActor()` is non-zero only
///         inside `execAsKeeper`. A caller that is not an Oilskin account, or cannot answer, reads as "not the
///         keeper" — a venue only ever pays the caller itself, so that changes nothing for anyone else.
library KeeperPath {
    function onKeeperPath(address account) internal view returns (bool) {
        (bool ok, bytes memory ret) = account.staticcall(abi.encodeCall(IOilskinAccount.keeperActor, ()));
        return ok && ret.length >= 32 && abi.decode(ret, (address)) != address(0);
    }
}
