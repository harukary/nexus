#!/usr/bin/env swift

import Foundation
import Security

guard CommandLine.arguments.count == 3 else {
    FileHandle.standardError.write(Data("usage: macos-keychain-write.swift <service> <account>\n".utf8))
    exit(2)
}

let service = Data(CommandLine.arguments[1].utf8)
let account = Data(CommandLine.arguments[2].utf8)
let secret = FileHandle.standardInput.readDataToEndOfFile()

guard !secret.isEmpty else {
    FileHandle.standardError.write(Data("secret input is empty\n".utf8))
    exit(2)
}

var item: SecKeychainItem?
let findStatus = service.withUnsafeBytes { serviceBytes in
    account.withUnsafeBytes { accountBytes in
        SecKeychainFindGenericPassword(
            nil,
            UInt32(service.count),
            serviceBytes.baseAddress,
            UInt32(account.count),
            accountBytes.baseAddress,
            nil,
            nil,
            &item
        )
    }
}

let status: OSStatus
if findStatus == errSecSuccess, let item {
    status = secret.withUnsafeBytes { secretBytes in
        SecKeychainItemModifyAttributesAndData(item, nil, UInt32(secret.count), secretBytes.baseAddress)
    }
} else if findStatus == errSecItemNotFound {
    status = service.withUnsafeBytes { serviceBytes in
        account.withUnsafeBytes { accountBytes in
            secret.withUnsafeBytes { secretBytes in
                SecKeychainAddGenericPassword(
                    nil,
                    UInt32(service.count),
                    serviceBytes.baseAddress,
                    UInt32(account.count),
                    accountBytes.baseAddress,
                    UInt32(secret.count),
                    secretBytes.baseAddress!,
                    nil
                )
            }
        }
    }
} else {
    status = findStatus
}

guard status == errSecSuccess else {
    FileHandle.standardError.write(Data("Keychain operation failed: \(status)\n".utf8))
    exit(1)
}
