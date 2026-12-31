import UIKit
import HomeKit

// One locally bound service only. No discovery API, inbound sockets or command strings.
final class LampScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        let view = UIViewController()
        let label = UILabel()
        label.text = "JARVIS   正在核对灯光状态"
        label.backgroundColor = .systemBackground
        label.textAlignment = .center
        view.view = label
        window.rootViewController = view
        scene.sizeRestrictions?.minimumSize = CGSize(width: 340, height: 120)
        scene.sizeRestrictions?.maximumSize = CGSize(width: 380, height: 160)
        self.window = window
        window.makeKeyAndVisible()
    }
}

@main
final class LampApp: UIResponder, UIApplicationDelegate, HMHomeManagerDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = LampScene.self
        return config
    }
    private var manager: HMHomeManager?
    private var started = false

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let manager = HMHomeManager()
        self.manager = manager
        manager.delegate = self
        DispatchQueue.main.asyncAfter(deadline: .now() + (CommandLine.arguments.dropFirst() == ["identify"] ? 60 : 10)) { self.finish(["error": "timeout"]) }
        return true
    }

    private func finish(_ result: [String: Any]) -> Never {
        let data = try! JSONSerialization.data(withJSONObject: result)
        FileHandle.standardOutput.write(Data("LAMP ".utf8) + data + Data([10]))
        exit(result["error"] == nil ? 0 : 1)
    }

    func homeManagerDidUpdateHomes(_ manager: HMHomeManager) {
        guard !started else { return }
        guard UIApplication.shared.applicationState == .active else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.homeManagerDidUpdateHomes(manager) }
            return
        }
        started = true
        guard manager.authorizationStatus.contains(.authorized) else { finish(["error":"permission"]) }
        let rooms = manager.homes.filter { $0.name == Binding.home }
            .flatMap { $0.rooms }.filter { $0.name == Binding.room }
        guard rooms.count == 1 else { finish(["error":"no_unique_room"]) }
        let candidates = rooms[0].accessories.flatMap { $0.services }.filter {
            $0.serviceType == HMServiceTypeLightbulb
        }
        let groups = manager.homes.filter { $0.name == Binding.home }.flatMap { $0.serviceGroups }
            .filter { $0.name == Binding.lamp || $0.name == Binding.room + Binding.lamp }
        let allowed = candidates.filter { service in
            let names = [service.name, service.accessory?.name ?? ""]
            return groups.contains { $0.services.contains(service) } ||
                names.contains { $0 == Binding.lamp || $0 == Binding.room + Binding.lamp }
        }
        if CommandLine.arguments.dropFirst() == ["identify"] {
            finish(["candidates":candidates.count, "matched":allowed.map { $0.uniqueIdentifier.uuidString },
                    "groups":groups.count])
        }
        let lights = allowed.filter { $0.uniqueIdentifier.uuidString == Binding.service }
        guard lights.count == 1 else { finish(["error":"no_unique_service"]) }
        guard lights[0].accessory?.isReachable == true,
              let power = lights[0].characteristics.first(where: { $0.characteristicType == HMCharacteristicTypePowerState }),
              let level = lights[0].characteristics.first(where: { $0.characteristicType == HMCharacteristicTypeBrightness })
        else { finish(["error":"offline_or_unsupported"]) }
        let args = Array(CommandLine.arguments.dropFirst())
        Task { @MainActor in
            do {
                try await Task.sleep(nanoseconds: 250_000_000)
                guard UIApplication.shared.applicationState == .active else { finish(["error":"inactive"]) }
                @MainActor func read() async throws -> (Bool, Int) {
                    try await power.readValue()
                    try await level.readValue()
                    guard let on = power.value as? NSNumber, let percent = level.value as? NSNumber,
                          (0...100).contains(percent.intValue) else { finish(["error":"unknown"]) }
                    return (on.boolValue, percent.intValue)
                }
                var (on, pct) = try await read()
                var changed = false
                if args != ["read"] {
                    guard args == ["on"] || args == ["off"] ||
                          (args.count == 2 && args[0] == "on" && (1...100).contains(Int(args[1]) ?? 0))
                    else { finish(["error":"invalid_action"]) }
                    let target = args[0] == "on"
                    let requested = args.count == 2 ? Int(args[1]) : nil
                    if on != target {
                        try await power.writeValue(NSNumber(value: target))
                        changed = true
                    }
                    if let requested, pct != requested || !on {
                        try await level.writeValue(NSNumber(value: requested))
                        changed = true
                    }
                    for _ in 0..<5 {
                        (on, pct) = try await read()
                        if on == target && (requested == nil || requested == pct) { break }
                        try await Task.sleep(nanoseconds: 300_000_000)
                    }
                    guard on == target && (requested == nil || requested == pct) else { finish(["error":"unverified"]) }
                }
                finish(["state": on ? "on" : "off", "brightness_pct": pct, "changed": changed, "verified": true])
            } catch { finish(["error":"homekit_error", "code":(error as NSError).code, "domain":(error as NSError).domain]) }
        }
    }
}
