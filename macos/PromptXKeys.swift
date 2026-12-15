import Foundation
import CryptoKit
import Security

enum Failure: Error { case unavailable }

func masterKey(create: Bool) throws -> SymmetricKey {
    let lookup: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.chenxicore.promptx",
        kSecAttrAccount as String: "PromptX model encryption key"
    ]
    var request = lookup
    request[kSecReturnData as String] = true
    var value: CFTypeRef?
    let result = SecItemCopyMatching(request as CFDictionary, &value)
    if result == errSecSuccess, let data = value as? Data, data.count == 32 {
        return SymmetricKey(data: data)
    }
    guard create, result == errSecItemNotFound else { throw Failure.unavailable }
    let key = SymmetricKey(size: .bits256)
    var item = lookup
    item[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let added = SecItemAdd(item as CFDictionary, nil)
    if added == errSecDuplicateItem { return try masterKey(create: false) }
    guard added == errSecSuccess else { throw Failure.unavailable }
    return key
}

@main struct Keys {
    static func main() {
        do {
            let data = FileHandle.standardInput.readDataToEndOfFile()
            let output: Data
            switch CommandLine.arguments.last {
            case "protect":
                let box = try AES.GCM.seal(data, using: masterKey(create: true))
                guard let bytes = box.combined else { throw Failure.unavailable }
                output = bytes
            case "unprotect":
                output = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: masterKey(create: false))
            default: throw Failure.unavailable
            }
            FileHandle.standardOutput.write(output)
        } catch { exit(1) }
    }
}
