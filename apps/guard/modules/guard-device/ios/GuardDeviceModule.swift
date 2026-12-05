import ExpoModulesCore
import Foundation
import Security
import Vision

/// Guard app device security on iOS (spec §9.3–9.5). Same JS API as Android:
/// a Secure Enclave P-256 key (software key on the simulator), ECDSA-SHA256 DER signatures,
/// a monotonic clock that keeps counting during sleep, a per-boot id, and Vision face checks.
public class GuardDeviceModule: Module {
  // SPKI header for an uncompressed P-256 public key (id-ecPublicKey, prime256v1).
  private static let spkiHeader: [UInt8] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
    0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
  ]

  public func definition() -> ModuleDefinition {
    Name("GuardDevice")

    Function("hasKey") { (alias: String) -> Bool in
      return Self.findKey(alias) != nil
    }

    AsyncFunction("generateKey") { (alias: String) -> [String: Any] in
      Self.deleteKey(alias)
      var secureEnclave = true
      var key = Self.createKey(alias, secureEnclave: true)
      if key == nil {
        secureEnclave = false
        key = Self.createKey(alias, secureEnclave: false)
      }
      guard let privateKey = key, let pub = Self.publicKeyBase64(privateKey) else {
        throw Exception(name: "ERR_KEYGEN", description: "Could not create the device key")
      }
      return ["publicKey": pub, "strongBox": secureEnclave]
    }

    Function("getPublicKey") { (alias: String) -> String? in
      guard let key = Self.findKey(alias) else { return nil }
      return Self.publicKeyBase64(key)
    }

    AsyncFunction("sign") { (alias: String, data: String) -> String in
      guard let key = Self.findKey(alias) else {
        throw Exception(name: "ERR_NO_KEY", description: "No device key: activate the app again")
      }
      var error: Unmanaged<CFError>?
      guard
        let sig = SecKeyCreateSignature(
          key, .ecdsaSignatureMessageX962SHA256, Data(data.utf8) as CFData, &error)
      else {
        throw Exception(name: "ERR_SIGN", description: "Could not sign")
      }
      return (sig as Data).base64EncodedString()
    }

    Function("deleteKey") { (alias: String) in
      Self.deleteKey(alias)
    }

    Function("elapsedRealtime") { () -> Double in
      // Darwin's CLOCK_MONOTONIC keeps counting while the phone sleeps, and the user can't set it.
      return Double(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1_000_000.0
    }

    Function("bootId") { () -> String in
      var size = 0
      if sysctlbyname("kern.bootsessionuuid", nil, &size, nil, 0) == 0, size > 0 {
        var buf = [CChar](repeating: 0, count: size)
        if sysctlbyname("kern.bootsessionuuid", &buf, &size, nil, 0) == 0 {
          return "bs:" + String(cString: buf)
        }
      }
      var tv = timeval()
      var len = MemoryLayout<timeval>.size
      sysctlbyname("kern.boottime", &tv, &len, nil, 0)
      return "bt:\(tv.tv_sec / 60)"
    }

    // STUB (D-040): iPhones have App Attest instead of Play Integrity; not built yet. The app reports
    // "unavailable" and the server records "could not check" (never a failure).
    AsyncFunction("requestIntegrityToken") { (_: String, _: Double) -> String in
      throw Exception(name: "ERR_INTEGRITY", description: "Not available on iPhone yet")
    }

    AsyncFunction("detectFaces") { (uri: String) -> [[String: Any?]] in
      guard let url = URL(string: uri) else {
        throw Exception(name: "ERR_IMAGE", description: "Could not read the photo")
      }
      let request = VNDetectFaceRectanglesRequest()
      let handler = VNImageRequestHandler(url: url, options: [:])
      try handler.perform([request])
      let faces = request.results ?? []
      return faces.map { f in
        let yawDeg = (f.yaw?.doubleValue ?? 0) * 180.0 / Double.pi
        let rollDeg = (f.roll?.doubleValue ?? 0) * 180.0 / Double.pi
        // Vision gives no eye/smile probabilities: the app only offers "turn your head" on iOS.
        return [
          "yaw": yawDeg,
          "roll": rollDeg,
          "leftEyeOpen": nil,
          "rightEyeOpen": nil,
          "smiling": nil,
          "width": Double(f.boundingBox.width),
        ]
      }
    }
  }

  private static func tag(_ alias: String) -> Data { Data("app.guardops.\(alias)".utf8) }

  private static func createKey(_ alias: String, secureEnclave: Bool) -> SecKey? {
    var flags: SecAccessControlCreateFlags = []
    if secureEnclave { flags = [.privateKeyUsage] }
    guard
      let access = SecAccessControlCreateWithFlags(
        kCFAllocatorDefault, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, flags, nil)
    else { return nil }
    var attrs: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: tag(alias),
        kSecAttrAccessControl as String: access,
      ],
    ]
    if secureEnclave { attrs[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave }
    return SecKeyCreateRandomKey(attrs as CFDictionary, nil)
  }

  private static func findKey(_ alias: String) -> SecKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: tag(alias),
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnRef as String: true,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let found = item
    else { return nil }
    return (found as! SecKey)
  }

  private static func deleteKey(_ alias: String) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: tag(alias),
    ]
    SecItemDelete(query as CFDictionary)
  }

  private static func publicKeyBase64(_ privateKey: SecKey) -> String? {
    guard let pub = SecKeyCopyPublicKey(privateKey),
      let raw = SecKeyCopyExternalRepresentation(pub, nil) as Data?
    else { return nil }
    return (Data(spkiHeader) + raw).base64EncodedString()
  }
}
