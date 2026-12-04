// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// LOCAL e2e only: Ownable ERC-721 whose tokenURI is a data: URI with a tiny SVG image.
contract LocalNft is ERC721, Ownable {
    constructor(address o) ERC721("Local Foots", "LFOOT") Ownable(o) {}
    function mint(address to, uint256 id) external onlyOwner { _mint(to, id); }
    function tokenURI(uint256 id) public pure override returns (string memory) {
        string memory n = Strings.toString(id);
        return string.concat('data:application/json,{"name":"Foot ', n, '","image":"data:image/svg+xml,',
            '%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 10 10%27%3E%3Ctext y=%279%27%3E', n, '%3C/text%3E%3C/svg%3E"}');
    }
}
