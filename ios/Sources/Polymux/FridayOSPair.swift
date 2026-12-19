import Foundation
import Security

// One scan signs in every FridayOS app on the phone. The QR on systems /account lists each app:
// {"v":2,"app":"friday","url":…,"sso":…,"apps":{"indrajaal":{"url":…,"sso":…},"ccdeck":{…}}}
// (v1 is the top-level app alone). The app that scans trades every token at <url>/api/pair and
// leaves each other app's sign-in in a keychain group all three share; each takes its own on
// launch or foreground. Short-lived SSO tokens can't wait for the other apps to be opened.
// ponytail: the same file is copied into friday/, indrajaal/ and cc-deck/ ios (only `group`
// differs) until a shared Swift package exists (audit P02).
enum FridayOSPair {
    // "<team>.com.cyberneel.fridayos": the team prefix from PolymuxKeychainGroup (ios-ota.xcconfig),
    // so a build signed by another team uses its own.
    static let group = ((Bundle.main.object(forInfoDictionaryKey: "PolymuxKeychainGroup") as? String)?
        .split(separator: ".").first.map(String.init) ?? "") + ".com.cyberneel.fridayos"

    enum Result: Sendable { case ok(url: String, password: String), expired, failed }
    typealias Code = (url: String, sso: String)

    // App id → its URL and token; empty when the text isn't a sign-in code. Tolerates text around
    // the JSON (a pasted link).
    static func parse(_ raw: String) -> [String: Code] {
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let s = t.firstIndex(of: "{"), let e = t.lastIndex(of: "}"),
              let obj = try? JSONSerialization.jsonObject(with: Data(t[s...e].utf8)) as? [String: Any] else { return [:] }
        var out: [String: Code] = [:]
        for (app, v) in obj["apps"] as? [String: Any] ?? [:] {
            if let d = v as? [String: Any], let u = d["url"] as? String, let k = d["sso"] as? String { out[app] = (u, k) }
        }
        if let app = obj["app"] as? String, let u = obj["url"] as? String, let k = obj["sso"] as? String { out[app] = (u, k) }
        return out
    }

    // Unauthenticated exchange: POST <url>/api/pair {sso} → 200 {ok:true,password} / 401 (expired or invalid).
    static func pair(_ c: Code) async -> Result {
        var base = c.url.trimmingCharacters(in: .whitespacesAndNewlines)
        while base.hasSuffix("/") { base.removeLast() }
        guard let u = URL(string: base + "/api/pair"), u.scheme == "https" || u.scheme == "http" else { return .failed }
        var req = URLRequest(url: u, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["sso": c.sso])
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let http = resp as? HTTPURLResponse else { return .failed }
        if http.statusCode == 401 { return .expired }
        guard http.statusCode == 200,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["ok"] as? Bool) == true, let pw = obj["password"] as? String, !pw.isEmpty else { return .failed }
        return .ok(url: base, password: pw)
    }

    // Trades the other apps' tokens in the background and leaves their sign-ins for them.
    static func handOff(_ codes: [String: Code], except me: String) {
        for (app, c) in codes where app != me {
            Task.detached {
                if case .ok(let url, let pw) = await pair(c) { save(app, url: url, password: pw) }
            }
        }
    }

    static func save(_ app: String, url: String, password: String) {
        guard let v = try? JSONSerialization.data(withJSONObject: ["url": url, "password": password]) else { return }
        SecItemDelete(query(app) as CFDictionary)
        var add = query(app)
        add[kSecValueData as String] = v
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        SecItemAdd(add as CFDictionary, nil)
    }

    // This app's sign-in, left by a scan in another app. Taken once (deleted on read), so signing
    // out later sticks.
    static func take(_ app: String) -> (url: String, password: String)? {
        var q = query(app)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        SecItemDelete(query(app) as CFDictionary)
        guard let o = try? JSONSerialization.jsonObject(with: d) as? [String: String],
              let u = o["url"], let p = o["password"], !u.isEmpty, !p.isEmpty else { return nil }
        return (u, p)
    }

    private static func query(_ app: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "fridayos.pair",
         kSecAttrAccount as String: app, kSecAttrAccessGroup as String: group]
    }
}
