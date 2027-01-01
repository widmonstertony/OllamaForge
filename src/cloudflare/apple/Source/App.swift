import UIKit
import HomeKit

// Resolve services inside the locally bound home. No inbound sockets.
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
        DispatchQueue.main.asyncAfter(deadline: .now() + (CommandLine.arguments.dropFirst() == ["identify"] ? 60 : 24)) { self.finish(["error": "timeout"]) }
        return true
    }

    private func finish(_ result: [String: Any]) -> Never {
        let data = try! JSONSerialization.data(withJSONObject: result)
        FileHandle.standardOutput.write(Data("LAMP ".utf8) + data + Data([10]))
        exit(result["error"] == nil ? 0 : 1)
    }

    private func thermostat(_ home: HMHome, args:[String]) {
        let units = home.accessories.flatMap { $0.services }.filter { $0.serviceType == HMServiceTypeThermostat }
        guard units.count == 1, let unit=units.first, unit.accessory?.isReachable==true else {finish(["error":"no_unique_thermostat"])}
        func item(_ kind:String) -> HMCharacteristic? { unit.characteristics.first{$0.characteristicType==kind} }
        guard args.count==2, let actual=item(HMCharacteristicTypeCurrentTemperature),
              let target=item(HMCharacteristicTypeTargetTemperature),
              let mode=item(HMCharacteristicTypeTargetHeatingCooling) else {finish(["error":"unsupported"])}
        Task { @MainActor in
            do {
                try await mode.readValue()
                guard let m=(mode.value as? NSNumber)?.intValue,(0...3).contains(m) else {finish(["error":"unknown"])}
                let primary = m==3 ? item(HMCharacteristicTypeCoolingThreshold) : target
                let secondary = m==3 ? item(HMCharacteristicTypeHeatingThreshold) : nil
                guard let primary else {finish(["error":"unsupported"])}
                if args[1] != "read" {
                    guard (m==1 || m==2),let value=Double(args[1]), (16...30).contains(value),
                          primary.properties.contains(HMCharacteristicPropertyWritable),
                          UIApplication.shared.applicationState == .active
                    else {finish(["error":"mode_or_range"])}
                    try await primary.writeValue(NSNumber(value:value))
                }
                try await actual.readValue()
                try await primary.readValue()
                if let secondary {try await secondary.readValue()}
                guard let room=(actual.value as? NSNumber)?.doubleValue,
                      let set=(primary.value as? NSNumber)?.doubleValue,
                      args[1]=="read" || abs(set-(Double(args[1]) ?? -100))<0.1 else {finish(["error":"unverified"])}
                var data:[String:Any]=["verified":true,"mode":["off","heat","cool","auto"][m],"current":room,"set":set]
                if let lo=(secondary?.value as? NSNumber)?.doubleValue {data["lower"]=lo}
                finish(data)
            } catch {finish(["error":"thermostat"])}
        }
    }


    private func homeLights(_ home: HMHome, args:[String]) {
        let lights = home.accessories.flatMap { $0.services }.filter { $0.serviceType == HMServiceTypeLightbulb }
        func id(_ s: HMService) -> String { s.uniqueIdentifier.uuidString }
        var choices = [[String:Any]]()
        func option(_ label:String, _ aliases:[String], _ items:[HMService]) {
            guard !items.isEmpty else { return }
            let ids = Array(Set(items.map(id))).sorted()
            choices.append(["label":label,"aliases":aliases,"ids":ids])
        }
        if args == ["catalog"] {
            option("全屋灯光",["全屋","全屋灯","全家灯","所有灯","全部灯","all lights"],lights)
            for room in home.rooms {
                option(room.name + "全部灯",[room.name,room.name+"灯",room.name+"所有灯"],
                    lights.filter{$0.accessory?.room?.uniqueIdentifier == room.uniqueIdentifier})
            }
            for group in home.serviceGroups {
                let items = lights.filter { group.services.contains($0) }
                let rooms = Set(items.compactMap { $0.accessory?.room?.name })
                let prefix = rooms.count == 1 ? rooms.first! : ""
                let label = group.name.hasPrefix(prefix) ? group.name : prefix+group.name
                option(label,[group.name,label+"组",prefix+group.name],items)
            }
            for light in lights {
                let room = light.accessory?.room?.name ?? ""
                let name = light.name
                let label = name.hasPrefix(room) ? name : room+name
                var aliases=[name]
                if let a=light.accessory, a.services.filter({$0.serviceType == HMServiceTypeLightbulb}).count == 1 {
                    aliases += [a.name,room+a.name]
                }
                option(label,aliases,[light])
            }
            finish(["choices":choices])
        }
        guard args.count == 4, args[0] == "lights", ["on","off","read"].contains(args[1]) else {finish(["error":"invalid_action"])}
        let ids = Set(args[3].split(separator:",").map(String.init))
        let selected = lights.filter { ids.contains(id($0)) }
        guard !ids.isEmpty, selected.count == ids.count else {finish(["error":"changed"])}
        let level = Int(args[2])
        guard args[2] == "-" || (args[1]=="on" && (1...100).contains(level ?? 0)) else {finish(["error":"bad_level"])}
        let items = selected.compactMap { light -> (HMCharacteristic, HMCharacteristic?)? in
            let power=light.characteristics.first { $0.characteristicType == HMCharacteristicTypePowerState }
            let brightness=light.characteristics.first { $0.characteristicType == HMCharacteristicTypeBrightness }
            guard let power, light.accessory?.isReachable == true, level == nil || brightness != nil else {return nil}
            return (power,brightness)
        }
        guard items.count == ids.count else {finish(["error":"offline_or_unsupported"])}
        Task { @MainActor in
            do {
                try await Task.sleep(nanoseconds:250_000_000)
                var states=[Bool](), levels=[Int](), changed=false
                for (power,brightness) in items {
                    guard UIApplication.shared.applicationState == .active else {finish(["error":"inactive"])}
                    try await power.readValue()
                    if args[1] != "read" {
                        let target=args[1]=="on"
                        if (power.value as? NSNumber)?.boolValue != target {
                            try await power.writeValue(NSNumber(value:target)); changed=true
                        }
                        if let level, let brightness {
                            try await brightness.writeValue(NSNumber(value:level)); changed=true
                        }
                    }
                    for retry in 0..<5 {
                        try await power.readValue()
                        if let brightness { try await brightness.readValue() }
                        guard let on=(power.value as? NSNumber)?.boolValue else {finish(["error":"unknown"])}
                        let pct=(brightness?.value as? NSNumber)?.intValue
                        if args[1]=="read" || (on == (args[1]=="on") && (level == nil || pct==level)) {
                            states.append(on)
                            if let pct {levels.append(pct)}
                            break
                        }
                        if retry==4 {finish(["error":"unverified"])}
                        try await Task.sleep(nanoseconds:200_000_000)
                    }
                }
                var result:[String:Any]=["verified":true,"changed":changed,"count":states.count,
                    "state":Set(states).count==1 ? (states[0] ? "on" : "off") : "mixed"]
                if levels.count==states.count && Set(levels).count==1 { result["brightness_pct"]=levels[0] }
                if !levels.isEmpty {result["min_pct"]=levels.min()!;result["max_pct"]=levels.max()!}
                finish(result)
            }catch{finish(["error":"unverified"])}
        }
    }


    func homeManagerDidUpdateHomes(_ manager: HMHomeManager) {
        guard !started else { return }
        guard UIApplication.shared.applicationState == .active else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.homeManagerDidUpdateHomes(manager) }
            return
        }
        started = true
        guard manager.authorizationStatus.contains(.authorized) else { finish(["error":"permission"]) }
        let request = Array(CommandLine.arguments.dropFirst())
        if ["catalog","lights","climate"].contains(request.first ?? "") {
            let homes = manager.homes.filter { $0.name == Binding.home }
            guard homes.count == 1 else {finish(["error":"no_unique_home"])}
            if request.first == "climate" {thermostat(homes[0],args:request)} else {homeLights(homes[0],args:request)}
            return
        }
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
